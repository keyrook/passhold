/**
 * A worker for D0's checks (src/probe.ts): the same WebCrypto checks as the
 * window, where the vault's engine runs, and a tick every second, to see
 * whether a worker keeps running while its window is hidden.
 */
import { cryptoChecks } from './checks.js';

const scope = self as unknown as { postMessage(message: unknown): void; onmessage: ((event: MessageEvent<string>) => void) | null };

let ticks = 0;
setInterval(() => scope.postMessage({ tick: ++ticks }), 1000);

scope.onmessage = async (event) => {
  if (event.data === 'checks') scope.postMessage({ checks: await cryptoChecks() });
  if (event.data === 'ping') scope.postMessage({ pong: ticks });
};
