/**
 * The window's side of the doors other programs knock at (docs/security.md,
 * Passhold for desktop): the SSH agent's and the command line's,
 * opened by the app (src-tauri/src/agent.rs, cli.rs), which hands each
 * message here with who the system says is asking.
 *
 * Each agent connection is the core's (`AgentConnection`, the code the
 * command line's agent runs too): what OpenSSH bound it to is kept here, in
 * the page, which outlives every lock, so a forwarded connection is never
 * taken for a local one by a worker that never saw its bind. The keys, the
 * plan, what was allowed until the lock and every signature are the worker's
 * (src/vault.ts). Locked, nothing is answered: the agent lists no key, signs
 * nothing, and a terminal is told to type its password.
 *
 * The person answers one question at a time, in the window, brought to the
 * front for it; nobody answering in a minute is a no. Where Touch ID or
 * Windows Hello opens the vault, a yes is theirs, checked by the worker: a
 * program that drives the screen can click a button, not give a finger.
 */
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { AgentConnection, fromBase64, toBase64, type AgentSide } from '@passhold/core';
import { askDesktop } from './ask.js';
import type { Caller, Finger, KeyAsked } from './vault.js';

export const AGENT_EVENT = 'passhold:agent';
export const AGENT_CLOSED = 'passhold:agent-closed';
export const CLI_EVENT = 'passhold:cli';
/** Nobody answering in a minute is a no. */
export const QUESTION_MS = 60_000;

/** What the person is asked. */
export type Question =
  | { kind: 'sign'; caller: Caller; key: KeyAsked; what: string; forwarded: { hosts: string[] } | null }
  | { kind: 'cli'; caller: Caller; checked: boolean; minutes: number; finger: Finger | null };

export type Answer = { allow: false } | { allow: true; untilLock: boolean };

export interface Doors {
  /** Whether the vault is open in the window: locked, every door answers nothing. */
  isOpen(): boolean;
  /** Asks the person, in the window. */
  ask(question: Question): Promise<Answer>;
}

interface AgentHeard {
  request: number;
  connection: number;
  message: string;
  caller: Caller;
}

interface CliHeard {
  request: number;
  ask: Record<string, unknown>;
  caller: Caller;
  checked: boolean;
}

const answer = (request: number, value: unknown) => invoke('door_answer', { request, answer: value }).catch(() => undefined);
const refusal = (refused: string, say: string) => ({ v: 1, refused, say });

/** Listens at both doors until the returned function stops it. */
export function openDoors(doors: Doors): () => void {
  const connections = new Map<number, AgentConnection>();
  // One question at a time: two at once could each be answered for the other.
  let asking: Promise<unknown> = Promise.resolve();
  const ask = (question: Question): Promise<Answer> => {
    const next = asking.then(async () => {
      if (!doors.isOpen()) return { allow: false } as Answer;
      await invoke('window_show').catch(() => undefined);
      const timeUp = new Promise<Answer>((done) => setTimeout(() => done({ allow: false }), QUESTION_MS));
      return Promise.race([doors.ask(question), timeUp]);
    });
    asking = next.catch(() => undefined);
    return next.catch(() => ({ allow: false }));
  };

  const sideFor = (caller: Caller): AgentSide => ({
    identities: async () => {
      if (!doors.isOpen()) return [];
      const keys = await askDesktop<{ blob: string; comment: string }[]>({ type: 'desktop/agentKeys' }).catch(() => []);
      return keys.map(({ blob, comment }) => ({ blob: fromBase64(blob), comment }));
    },
    sign: async ({ blob, data, flags, what, forwarded, binds }) => {
      if (!doors.isOpen()) return null;
      const asked = { type: 'desktop/agentSign' as const, blob: toBase64(blob), data: toBase64(data), flags, caller, forwarded };
      let said = await askDesktop<{ signature?: string; ask?: KeyAsked }>(asked).catch(() => ({}) as { signature?: string; ask?: KeyAsked });
      if (said.ask) {
        let hosts: string[] = [];
        if (forwarded) {
          // Named by known_hosts where it names them plainly, else by the key's fingerprint.
          const named = await invoke<(string | null)[]>('known_hosts', { keys: binds.map((bind) => toBase64(bind.hostKey)) }).catch(() => binds.map(() => null));
          hosts = binds.map((bind, index) => named[index] ?? bind.fingerprint);
          if (!hosts.length) hosts = ['a host it could not prove'];
        }
        const answered = await ask({ kind: 'sign', caller, key: said.ask, what, forwarded: forwarded ? { hosts } : null });
        if (!answered.allow || !doors.isOpen()) return null;
        said = await askDesktop<{ signature?: string }>({ ...asked, approved: { untilLock: answered.untilLock } }).catch(() => ({}));
      }
      return said.signature ? fromBase64(said.signature) : null;
    },
  });

  const onAgent = async ({ request, connection, message, caller }: AgentHeard) => {
    // Every message goes through its connection, locked or not: a bind made while locked still holds after,
    // and locked, the side lists no key and signs nothing.
    let open = connections.get(connection);
    if (!open) {
      open = new AgentConnection(sideFor(caller));
      connections.set(connection, open);
    }
    return answer(request, toBase64(await open.answer(fromBase64(message))));
  };

  const onCli = async ({ request, ask: asked, caller, checked }: CliHeard) => {
    if (!doors.isOpen()) return answer(request, refusal('locked', 'Passhold is locked on this computer: unlock it there, or type the password here.'));
    const first = await askDesktop<{ answer?: unknown; question?: { minutes: number; finger: Finger | null } }>({ type: 'desktop/cliAsk', ask: asked }).catch(() => ({}) as { answer?: unknown; question?: undefined });
    if (!first.question) return answer(request, first.answer ?? refusal('broken', 'Passhold could not answer.'));
    const answered = await ask({ kind: 'cli', caller, checked, ...first.question });
    if (!answered.allow || !doors.isOpen()) return answer(request, refusal('refused', 'Not unlocked: refused in Passhold.'));
    const handed = await askDesktop<{ answer: unknown }>({ type: 'desktop/cliHand', ask: asked }).catch(() => ({ answer: refusal('broken', 'Passhold could not answer.') }));
    return answer(request, handed.answer);
  };

  const stops: Promise<UnlistenFn>[] = [
    listen<AgentHeard>(AGENT_EVENT, (event) => void onAgent(event.payload)),
    listen<number>(AGENT_CLOSED, (event) => void connections.delete(event.payload)),
    listen<CliHeard>(CLI_EVENT, (event) => void onCli(event.payload)),
  ];
  return () => {
    for (const stop of stops) void stop.then((unlisten) => unlisten());
  };
}
