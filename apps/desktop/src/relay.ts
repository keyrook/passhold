/**
 * The window's side of the desktop worker's calls. What the worker hands its
 * page (`Relayed`) goes to the app, which alone reaches the account's server,
 * the vault's file, Windows Hello and Touch ID (src-tauri/src/main.rs). The window
 * reaches nothing itself: its policy lets it talk to the app and nothing else.
 *
 * Only the calls the worker makes are passed on: a worker that asked for
 * anything else of the app's would be refused here, before the app's own
 * permissions refuse it again.
 *
 * Imported before the page starts its worker, so the relay is there first.
 */
import { invoke } from '@tauri-apps/api/core';
import { setRelay } from '../../web/src/client.js';
import type { RelayAnswer, Relayed } from '../../web/src/protocol.js';

export const WORKER_CALLS: ReadonlySet<string> = new Set(['account_fetch', 'vault_read', 'vault_write', 'vault_forget', 'hello_available', 'hello_sign', 'hello_forget', 'touch_available', 'touch_make', 'touch_open']);

export async function passOn({ command, args }: Relayed): Promise<RelayAnswer> {
  if (!WORKER_CALLS.has(command)) return { ok: false, error: `The vault's worker makes no call "${command}".` };
  try {
    return { ok: true, value: await invoke(command, args) };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

setRelay(passOn);
