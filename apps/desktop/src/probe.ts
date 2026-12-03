/**
 * The checks of D0 and D1, run in the app's own window by a build made for
 * them (`npm run probe`, the `probe` feature), against the kit's server
 * (scripts/probe.ts). It writes what it found to the app, which writes it to
 * a file and quits (src-tauri/src/probe.rs).
 *
 * First, with the server there: WebCrypto in the window and in a worker; the
 * policy; a worker behind a hidden window; the app telling the window to
 * lock; the updater, with a good file, a changed one and an older one passed
 * off as newer; Google in the person's browser (played by the checks); a
 * sign-in with the password, after which the vault is kept on disk, sealed;
 * on a Mac, Touch ID (D3): the Secure Enclave refusing a key that asks for a
 * finger when none can be given, then the whole way through with the checks'
 * stand-in, a Secure Enclave key that asks for none; and last, links away:
 * Keyrook's open in the browser, nothing opens in the window. Then, with the
 * server there (D2): the doors — the SSH agent and the
 * command line — knocked at by the checks' runner while the vault is open
 * here, the person played by the answers below, the lock and the unlock on
 * the runner's word. Then, with the server stopped: the kept vault opens
 * offline.
 */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { newProviderFlow } from '@passhold/core';
import { ask, lock, restart, setRelay } from '../../web/src/client.js';
import type { SignInStep } from '../../web/src/protocol.js';
import { askDesktop } from './ask.js';
import { cryptoChecks, type Check } from './checks.js';
import { openDoors, type Answer, type Question } from './doors.js';
import { LOCK_EVENT } from './lock.js';
import { passOn } from './relay.js';
import type { FingerState } from './Unlock.js';
import probeWorkerUrl from './probe-worker.ts?worker&url';

interface Config {
  phase: 'first' | 'second' | 'agent';
  account: { email: string; password: string };
  /** The account's two passwords: looked for in what the window is handed, and in the file on disk. */
  secrets: string[];
  /** The Google account's recovery key: it has no password, and opens with this. */
  recoveryKey: string;
  os: string;
  arch: string;
  dataDir: string | null;
}

const said = document.getElementById('said')!;
const say = (line: string) => (said.textContent += `\n${line}`);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const failure = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error));

type TrustedTypesLike = { createPolicy(name: string, rules: { createScriptURL(url: string): string }): { createScriptURL(url: string): unknown } };
const policy = (globalThis as { trustedTypes?: TrustedTypesLike }).trustedTypes?.createPolicy('passhold-probe', {
  createScriptURL(url) {
    if (url !== probeWorkerUrl) throw new TypeError('Only the probe’s own worker.');
    return url;
  },
});

const report: Record<string, unknown> = {};

// Every call the vault's worker makes of the app, as src/relay.ts passes it: what, how long, and whether it came back.
const calls: { command: string; ms: number; ok: boolean; status?: number; error?: string }[] = [];
setRelay(async (call) => {
  const started = performance.now();
  const answer = await passOn(call);
  const status = answer.ok && call.command === 'account_fetch' ? (answer.value as { status: number }).status : undefined;
  calls.push({ command: call.command, ms: Math.round(performance.now() - started), ok: answer.ok, ...(status !== undefined ? { status } : {}), ...(answer.ok ? {} : { error: answer.error }) });
  return answer;
});
report.calls = calls;

const config = await invoke<Config>('probe_config');
report.app = { os: config.os, arch: config.arch, phase: config.phase, platform: __PASSHOLD_PLATFORM__, version: __PASSHOLD_VERSION__, userAgent: navigator.userAgent, dataDir: config.dataDir };

if (config.phase === 'agent') {
  // The doors, with the vault open (D2). The person is played here: a signature for "deny" is denied, one for
  // "until-lock" allowed until the lock, every other allowed once; a terminal is let in unless the runner said not to.
  say('The doors…');
  let open = false;
  let cliAnswer: Answer = { allow: true, untilLock: false };
  const questions: Record<string, unknown>[] = [];
  const unlockKept = async () => {
    await restart();
    const step = await ask<SignInStep>({ type: 'web/unlock', password: config.account.password });
    open = step.step === 'open';
    return step.step;
  };
  const shut = openDoors({
    isOpen: () => open,
    ask: async (question: Question): Promise<Answer> => {
      questions.push(
        question.kind === 'sign'
          ? { kind: 'sign', program: question.caller.program, from: question.caller.from, path: question.caller.path, pid: question.caller.pid, key: question.key.name, vault: question.key.vault, fingerprint: question.key.fingerprint, what: question.what, forwarded: question.forwarded?.hosts ?? null, finger: question.key.finger }
          : { kind: 'cli', program: question.caller.program, from: question.caller.from, path: question.caller.path, pid: question.caller.pid, checked: question.checked, minutes: question.minutes, finger: question.finger },
      );
      if (question.kind === 'cli') return cliAnswer;
      if (question.what.includes('deny')) return { allow: false };
      return { allow: true, untilLock: question.what.includes('until-lock') };
    },
  });
  report.agent = { opened: await unlockKept().catch((error: unknown) => failure(error)), questions };
  let last = 0;
  for (let waited = 0; waited < 400_000; waited += 200) {
    const signal = await invoke<string | null>('probe_signal');
    const [number, word] = (signal ?? '').split(':') as [string, string | undefined];
    if (Number(number) > last) {
      last = Number(number);
      const said: Record<string, unknown> = { n: last, word };
      if (word === 'lock') {
        // As the window locks (App.tsx): the doors close first, then the terminals the app let in, then the worker.
        open = false;
        await invoke('cli_forget');
        await askDesktop({ type: 'desktop/settle' }).catch(() => undefined);
        await lock();
      } else if (word === 'unlock') {
        said.step = await unlockKept().catch((error: unknown) => failure(error));
      } else if (word === 'status') {
        const status = await ask<{ state: string; data?: { items: unknown[]; wallet: unknown[] } }>({ type: 'vault/status' }).catch(() => null);
        said.items = (status?.data?.items.length ?? 0) + (status?.data?.wallet.length ?? 0);
        said.state = status?.state ?? null;
      } else if (word === 'cli-deny') {
        cliAnswer = { allow: false };
      } else if (word === 'cli-allow') {
        cliAnswer = { allow: true, untilLock: false };
      } else if (word === 'touch-forge' || word === 'touch-real') {
        // Touch ID's answers made up from now on, or real again: a made-up one must open nothing in the worker.
        await invoke('probe_touch_forge', { on: word === 'touch-forge' });
        said.forged = word === 'touch-forge';
      }
      said.questions = questions.length;
      said.open = open;
      await invoke('probe_ack', { said });
      if (word === 'done') break;
    }
    await sleep(200);
  }
  shut();
  await invoke('probe_report', { report });
} else if (config.phase === 'second') {
  // The server is stopped: the vault kept on this computer opens with the password alone.
  say('The kept vault, offline…');
  try {
    await restart();
    const whose = await askDesktop<{ email: string } | null>({ type: 'desktop/start' });
    const wrong = await ask({ type: 'web/unlock', password: 'not-the-password-1!' }).then(
      () => 'opened',
      (error: { key?: string }) => error.key ?? 'refused',
    );
    const started = performance.now();
    const step = await ask<SignInStep>({ type: 'web/unlock', password: config.account.password });
    const status = await ask<{ state: string; data?: { items: unknown[]; wallet: unknown[] } }>({ type: 'vault/status' });
    report.offline = {
      whose: whose?.email ?? null,
      wrongPassword: wrong,
      step: step.step,
      state: status.state,
      items: status.data?.items.length ?? 0,
      wallet: status.data?.wallet.length ?? 0,
      ms: Math.round(performance.now() - started),
    };
  } catch (error) {
    report.offline = { error: failure(error) };
  }
  await invoke('probe_report', { report });
} else {
  // 1. WebCrypto, in the window and in a worker.
  say('WebCrypto in the window…');
  report.window = await cryptoChecks();
  say('WebCrypto in a worker…');
  const worker = new Worker((policy ? policy.createScriptURL(probeWorkerUrl) : probeWorkerUrl) as string, { type: 'module', name: 'passhold-probe' });
  let workerTicks = 0;
  let pong: ((ticks: number) => void) | null = null;
  const workerChecks = new Promise<Check[]>((done) => {
    worker.onmessage = (event: MessageEvent<{ tick?: number; checks?: Check[]; pong?: number }>) => {
      if (event.data.tick !== undefined) workerTicks = event.data.tick;
      if (event.data.checks) done(event.data.checks);
      if (event.data.pong !== undefined) pong?.(event.data.pong);
    };
  });
  worker.postMessage('checks');
  report.worker = await workerChecks;

  // 2. The policy: nothing runs from a string, and the window reaches nothing but the app.
  say('The policy…');
  const attempt = async (run: () => unknown): Promise<string> => {
    try {
      await run();
      return 'allowed';
    } catch (error) {
      return `refused (${error instanceof Error ? error.name : 'error'})`;
    }
  };
  report.policy = {
    eval: await attempt(() => (0, eval)('1')),
    functionFromString: await attempt(() => new Function('return 1')()),
    fetchTheServer: await attempt(() => fetch(`${__KEYROOK_API__}/providers`)),
    fetchElsewhere: await attempt(() => fetch('https://example.com/')),
    trustedTypes: typeof (globalThis as { trustedTypes?: unknown }).trustedTypes === 'object',
    innerHTML: await attempt(() => {
      document.createElement('div').innerHTML = '<b>markup</b>';
    }),
    windowOpen: (() => {
      try {
        const opened = window.open('https://example.com/', '_blank');
        opened?.close();
        return opened ? 'opened' : 'refused';
      } catch (error) {
        return `refused (${error instanceof Error ? error.name : 'error'})`;
      }
    })(),
  };

  // 3. A hidden window: do its page and its workers go on, and answer when the app wakes them?
  say('The window hidden for 30 seconds…');
  const states: string[] = [];
  const onVisibility = () => states.push(document.visibilityState);
  document.addEventListener('visibilitychange', onVisibility);
  let pageTicks = 0;
  const ticking = setInterval(() => pageTicks++, 1000);
  const workerTicksBefore = workerTicks;
  await invoke('probe_window', { visible: false });
  await invoke('probe_wait', { ms: 30_000 });
  const woken = performance.now();
  const workerAnswered = await Promise.race([new Promise<number>((done) => ((pong = done), worker.postMessage('ping'))), sleep(5000).then(() => -1)]);
  const pingMs = Math.round(performance.now() - woken);
  await invoke('probe_window', { visible: true });
  clearInterval(ticking);
  document.removeEventListener('visibilitychange', onVisibility);
  report.hidden = { seconds: 30, pageTicks, workerTicks: workerTicks - workerTicksBefore, workerAnswered: workerAnswered >= 0, pingMs, visibility: states };

  // 4. The app tells the window to lock (the screen locked, the computer slept): the window hears it.
  say('The app saying to lock…');
  const heard = new Promise<string>((done) => void listen<string>(LOCK_EVENT, (event) => done(event.payload)));
  await sleep(200);
  await invoke('probe_lock');
  report.lockEvent = await Promise.race([heard, sleep(3000).then(() => null)]);

  // 5. Updates: a file signed for the version announced is taken; a changed file, or an older one announced as newer, is not.
  say('Updates…');
  report.updates = {
    good: await invoke('probe_update', { list: 'good' }),
    changed: await invoke('probe_update', { list: 'changed' }),
    older: await invoke('probe_update', { list: 'older' }),
    none: await invoke('probe_update', { list: 'latest' }),
  };

  // 6. Google in the person's browser (played by the checks), the answer taken on this computer alone; the account has no password, and opens with its recovery key.
  say('Google, in the browser…');
  try {
    await restart();
    const { verifier, challenge, state } = await newProviderFlow();
    const answer = await invoke<{ state: string; ticket: string | null; error: string | null }>('provider_sign_in', { provider: 'google', challenge, state });
    const step = answer.ticket ? await ask<SignInStep>({ type: 'web/provider', provider: 'google', ticket: answer.ticket, verifier }) : null;
    const opened = step?.step === 'locked' ? await ask<SignInStep>({ type: 'web/unlockRecoveryKey', recoveryKey: config.recoveryKey }) : null;
    await askDesktop({ type: 'desktop/settle' });
    const kept = await invoke<string | null>('vault_read');
    report.browserSignIn = { sameState: answer.state === state, ticket: Boolean(answer.ticket), step: step?.step ?? null, opened: opened?.step ?? null, kept: kept !== null, error: answer.error };
    await ask({ type: 'web/signOut' });
  } catch (error) {
    report.browserSignIn = { error: failure(error) };
  }

  // 7. The password: signed in, the vault opens, and is kept on disk, sealed.
  say('The password, and the vault kept…');
  try {
    await restart();
    const started = performance.now();
    const step = await ask<SignInStep>({ type: 'web/signIn', email: config.account.email, password: config.account.password });
    const status = await ask<{ state: string; data?: { items: unknown[]; wallet: unknown[] } }>({ type: 'vault/status' });
    const ms = Math.round(performance.now() - started);
    await askDesktop({ type: 'desktop/settle' });
    const kept = await invoke<string | null>('vault_read');
    const parsed = kept ? (JSON.parse(kept) as { format?: string; email?: string; vault?: { passwordIs?: string } }) : null;
    report.signIn = {
      step: step.step,
      state: status.state,
      items: status.data?.items.length ?? 0,
      wallet: status.data?.wallet.length ?? 0,
      ms,
      secretsInTheWindow: config.secrets.filter((secret) => JSON.stringify(status).includes(secret)).length,
      kept: parsed ? { format: parsed.format, email: parsed.email, passwordIs: parsed.vault?.passwordIs, secretsInTheFile: config.secrets.filter((secret) => kept!.includes(secret)).length, tokenInTheFile: kept!.includes('accessToken') } : null,
    };
  } catch (error) {
    report.signIn = { error: failure(error) };
  }

  // 8. Touch ID (D3), on a Mac. No finger can be given here: the Secure Enclave must refuse a key made as every
  // key is, opened where no question may be shown; then the whole way through — turned on with the password, the
  // vault locked, opened again — with the checks' stand-in, a key made in the Secure Enclave that asks for no finger.
  if (config.os === 'macos') {
    say('Touch ID…');
    try {
      const available = await invoke<boolean>('touch_available');
      const withoutAFinger = await invoke<{ said?: string; error?: string }>('probe_touch');
      const turnedOn = await askDesktop<{ failed?: string } | undefined>({ type: 'desktop/fingerOn', password: config.account.password });
      await askDesktop({ type: 'desktop/settle' });
      const text = await invoke<string | null>('vault_read');
      const kept = text ? (JSON.parse(text) as { touch?: { key: string; sealed: string } }) : null;
      // A lock: the worker that held the keys is ended, and an empty one reads the file.
      await restart();
      const state = await askDesktop<FingerState>({ type: 'desktop/finger' });
      const started = performance.now();
      const opened = await askDesktop<{ step?: string; failed?: string }>({ type: 'desktop/fingerUnlock' });
      const ms = Math.round(performance.now() - started);
      const status = await ask<{ state: string; data?: { items: unknown[]; wallet: unknown[] } }>({ type: 'vault/status' }).catch(() => null);
      report.touch = {
        available,
        withoutAFinger,
        on: turnedOn?.failed ?? 'on',
        kept: kept?.touch ? { key: atob(kept.touch.key).length, sealed: atob(kept.touch.sealed).length } : null,
        finger: state,
        opened: opened.step ?? opened.failed ?? null,
        items: (status?.data?.items.length ?? 0) + (status?.data?.wallet.length ?? 0),
        ms,
      };
      // Only where Touch ID opened the vault: a virtual Mac, with no Secure Enclave, has no key to retire.
      if (opened.step === 'open') {
        // A finger added or removed retires the key: the Secure Enclave says "gone" from then on. A seal cut short
        // is said the same way, without waiting on a finger set the checks cannot change. The copy must be dropped
        // from the file, the password must still open, and Touch ID be offered afresh — then turned on again, for
        // the doors' checks after these. The file is changed only once the worker that opened it has saved and
        // ended: it also holds the session's next tokens, sealed, and a copy read while it still syncs would put back a
        // pair the server already turned over — which ends the session, and the kept vault with it.
        await ask({ type: 'account/sync' });
        await askDesktop({ type: 'desktop/settle' });
        await restart();
        const whole = JSON.parse((await invoke<string | null>('vault_read'))!) as { touch: { sealed: string } };
        whole.touch.sealed = btoa(atob(whole.touch.sealed).slice(1));
        await invoke('vault_write', { text: JSON.stringify(whole) });
        await restart();
        const gone = await askDesktop<{ step?: string; failed?: string }>({ type: 'desktop/fingerUnlock' });
        const after = await askDesktop<FingerState>({ type: 'desktop/finger' });
        const dropped = !(JSON.parse((await invoke<string | null>('vault_read'))!) as { touch?: unknown }).touch;
        const byPassword = await ask<{ step: string }>({ type: 'web/unlock', password: config.account.password }).then((step) => step.step, (error: unknown) => failure(error));
        const again = await askDesktop<{ failed?: string } | undefined>({ type: 'desktop/fingerOn', password: config.account.password });
        await askDesktop({ type: 'desktop/settle' });
        report.touch = { ...(report.touch as object), retired: { said: gone.failed ?? gone.step ?? null, on: after.on, dropped, byPassword, again: again?.failed ?? 'on' } };
      }
    } catch (error) {
      report.touch = { ...((report.touch as object | undefined) ?? {}), error: failure(error) };
    }
  }

  // 9. Last, links away: Keyrook's opens in the person's browser, the other nowhere; the window stays.
  say('Links away…');
  await invoke('probe_partial', { report });
  const refusedBefore = await invoke<number>('probe_refused');
  location.href = 'https://account.keyrook.com/#devices';
  await sleep(1500);
  location.href = 'https://example.com/';
  await sleep(1500);
  report.navigation = { stayed: location.protocol !== 'https:' || location.host !== 'example.com', refused: (await invoke<number>('probe_refused')) - refusedBefore };

  say('Done.');
  await invoke('probe_report', { report });
}
