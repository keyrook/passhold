/**
 * The desktop app's vault worker: the web vault's engine, kept on disk
 * (`DesktopVault`, src/vault.ts), the one place in the window that holds
 * Passhold's key, the records key and the opened vault, ended at every lock.
 *
 * The window may reach nothing but the app (its policy's `connect-src`), so
 * every call the engine makes outside itself — a request to the account's
 * server, the sealed file, Windows Hello, Touch ID — is handed to the page (`Relayed`),
 * which hands it to the app (src-tauri/src/main.rs). A request goes out with
 * no origin, as Android's do, and names this build (`passhold-macos/…`): the
 * window's own origin is the same in every Tauri app, so the server never
 * takes it for Passhold's.
 */
import { namedClient, type Fetcher } from '@keyrook/account';
import { fromBase64, toBase64 } from '@passhold/core';
import type { RelayAnswer, RelayReply, ToWorker } from '../../web/src/protocol.js';
import { DesktopVault, type DesktopRequest } from './vault.js';

/** The worker's own scope: it hears only the page that started it. */
const scope = self as unknown as { postMessage(message: unknown): void; onmessage: ((event: MessageEvent<ToWorker | RelayReply>) => void) | null };

/** A server that never answers must not hold the vault's queue forever, as in the web vault. */
const TIMEOUT = 20_000;
/** Windows Hello and Touch ID wait on their owner's face, finger or PIN. */
const FINGER_TIMEOUT = 120_000;
const FINGER_CALLS = new Set(['hello_sign', 'touch_make', 'touch_open']);
/** Statuses an answer carries no body with: a `Response` refuses one. */
const NO_BODY = new Set([101, 103, 204, 205, 304]);
const SYSTEMS: Record<string, string> = { macos: 'macOS', windows: 'Windows', linux: 'Linux' };

let next = 1;
const waiting = new Map<number, (answer: RelayAnswer) => void>();

/** One of the app's commands, by way of the page: its value, or a TypeError saying why there was none. */
function call<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  const id = next++;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => {
        waiting.delete(id);
        reject(new TypeError(`The app did not answer (${command}).`));
      },
      FINGER_CALLS.has(command) ? FINGER_TIMEOUT : TIMEOUT,
    );
    waiting.set(id, (answer) => {
      clearTimeout(timer);
      if (answer.ok) resolve(answer.value as T);
      else reject(new TypeError(answer.error));
    });
    scope.postMessage({ relay: { id, command, args } });
  });
}

interface Incoming {
  status: number;
  headers: [string, string][];
  body: string;
}

/** `fetch`, as far as the engine can tell: the request goes by the page and the app, and its answer comes back as one. Fails as `fetch` fails when nothing answers. */
const relayed: Fetcher = async (input, init) => {
  const request = new Request(input, init);
  const body = request.method === 'GET' || request.method === 'HEAD' ? null : toBase64(new Uint8Array(await request.arrayBuffer()));
  const headers: [string, string][] = [];
  request.headers.forEach((value, name) => headers.push([name, value]));
  const answer = await call<Incoming>('account_fetch', { request: { url: request.url, method: request.method, headers, body } });
  return new Response(NO_BODY.has(answer.status) ? null : (fromBase64(answer.body) as BufferSource), { status: answer.status, headers: answer.headers });
};

const vault: DesktopVault = new DesktopVault(
  {
    baseUrl: __KEYROOK_API__,
    fetcher: namedClient(relayed, `passhold-${__PASSHOLD_PLATFORM__}/${__PASSHOLD_VERSION__}`),
    deviceName: `Passhold on ${SYSTEMS[__PASSHOLD_PLATFORM__] ?? 'a computer'}`,
    emit: (message) => {
      const passed = vault.heard(message);
      if (passed) scope.postMessage(passed);
    },
  },
  { call },
);

scope.onmessage = async (event) => {
  const data = event.data as Partial<ToWorker & RelayReply> | null;
  if (data && typeof data.relayed === 'number' && data.answer) {
    waiting.get(data.relayed)?.(data.answer);
    waiting.delete(data.relayed);
    return;
  }
  const { id, request } = data ?? {};
  if (typeof id !== 'number' || !request || typeof request !== 'object') return;
  scope.postMessage({ id, envelope: await vault.answer(request as ToWorker['request'] & DesktopRequest) });
};
