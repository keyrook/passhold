/**
 * Passhold for desktop's window: the web vault's screens for signing in and
 * for the vault, its own for unlocking, and its own rules for when to lock.
 * The worker behind it keeps the vault on this computer (src/vault.ts), and
 * the window holds no key and no session: it asks. It also answers the doors
 * other programs knock at (src/doors.ts): the SSH agent and the command line,
 * each question put to the person here, and nothing answered while locked.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { CodeIcon } from '../../extension/src/ui/icons.js';
import { invoke } from '@tauri-apps/api/core';
import { newProviderFlow, type SignInProvider } from '@passhold/core';
import { BackgroundError } from '../../extension/src/lib/messaging.js';
import { useVault } from '../../extension/src/ui/hooks.js';
import { ask, clearLockNote, lock, onSession, restart } from '../../web/src/client.js';
import type { SignInStep } from '../../web/src/protocol.js';
import { SignInScreen } from '../../web/src/screens/SignIn.js';
import { SecondStepScreen } from '../../web/src/screens/Unlock.js';
import { VaultScreen } from '../../web/src/screens/Vault.js';
import { webFail } from '../../web/src/words.js';
import { askDesktop } from './ask.js';
import { keepLockMinutes, keptLockMinutes, watchLock } from './lock.js';
import { UnlockScreen } from './Unlock.js';
import { AgentPanel, QuestionDialog, useAgentShown } from './Questions.js';
import { openDoors, QUESTION_MS, type Answer, type Question } from './doors.js';
import { DESKTOP_WORDS } from './words.js';


type Phase =
  | { name: 'boot' }
  | { name: 'signedOut'; said: string | null }
  | { name: 'secondStep'; passkeys: boolean }
  | { name: 'locked'; email: string }
  | { name: 'open' };

interface BrowserAnswer {
  state: string;
  ticket: string | null;
  error: string | null;
}

/**
 * Google or GitHub in the person's own browser, the answer taken on this
 * computer alone (src-tauri/src/browser.rs): the verifier never leaves this
 * window, and an answer to another sign-in spends nothing.
 */
async function signInWithBrowser(provider: SignInProvider): Promise<SignInStep> {
  const { verifier, challenge, state } = await newProviderFlow();
  const answer = await invoke<BrowserAnswer>('provider_sign_in', { provider, challenge, state });
  if (answer.state !== state) webFail('notThisSignIn');
  if (!answer.ticket) throw new BackgroundError('no ticket', answer.error === 'denied' ? 'error.providerDenied' : 'error.providerFailed');
  return ask<SignInStep>({ type: 'web/provider', provider, ticket: answer.ticket, verifier });
}

export function App() {
  const [phase, setPhase] = useState<Phase>({ name: 'boot' });
  const [lockMinutes, setLockMinutes] = useState(keptLockMinutes);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const minutesRef = useRef(lockMinutes);
  minutesRef.current = lockMinutes;
  const email = useRef('');
  const [question, setQuestion] = useState<{ question: Question; answer: (answer: Answer) => void } | null>(null);
  const questionRef = useRef(question);
  questionRef.current = question;

  /** Whatever a program asked, answered no: the vault is locking, or its time is up. */
  const dropQuestion = useCallback(() => questionRef.current?.answer({ allow: false }), []);

  /** Every unlock the app handed a terminal, taken away (src-tauri/src/cli.rs): at every lock, and as the vault leaves. */
  const endTerminals = useCallback(() => {
    dropQuestion();
    void invoke('cli_forget').catch(() => undefined);
  }, [dropQuestion]);

  /** Whose vault this computer keeps, as a new worker reads it: locked, or signed out when none is kept. */
  const settle = useCallback(async () => {
    const kept = await askDesktop<{ email: string } | null>({ type: 'desktop/start' }).catch(() => null);
    if (kept) email.current = kept.email;
    setPhase(kept ? { name: 'locked', email: kept.email } : { name: 'signedOut', said: null });
  }, []);

  const step = useCallback(
    (next: SignInStep) => {
      if (next.step === 'open') setPhase({ name: 'open' });
      else if (next.step === 'locked') setPhase({ name: 'locked', email: email.current });
      else setPhase({ name: 'secondStep', passkeys: next.passkeys });
    },
    [],
  );

  const doLock = useCallback(async () => {
    if (phaseRef.current.name !== 'open') return;
    // The screens go first, with every item they drew; then the worker that held the keys, once what changed is kept on disk.
    setPhase({ name: 'boot' });
    endTerminals();
    await askDesktop({ type: 'desktop/settle' }).catch(() => undefined);
    await lock();
    await settle();
  }, [settle, endTerminals]);

  const signOut = useCallback(async () => {
    setPhase({ name: 'signedOut', said: null });
    endTerminals();
    await ask({ type: 'web/signOut' }).catch(() => undefined);
    email.current = '';
    await restart();
  }, [endTerminals]);

  useEffect(() => {
    void settle();
    // The doors: answered only while the vault is open here, each question put to the person in this window.
    const shut = openDoors({
      isOpen: () => phaseRef.current.name === 'open',
      ask: (asked) =>
        new Promise<Answer>((resolve) => {
          let done = false;
          const answer = (given: Answer) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            setQuestion((now) => (now?.question === asked ? null : now));
            resolve(given);
          };
          // Nobody answering in a minute is a no.
          const timer = setTimeout(() => answer({ allow: false }), QUESTION_MS);
          setQuestion({ question: asked, answer });
        }),
    });
    // The server ended the session: the vault went with it (src/vault.ts), and the window signs in again.
    const stop = onSession((session) => {
      if (!session && phaseRef.current.name !== 'signedOut' && phaseRef.current.name !== 'boot') {
        email.current = '';
        setPhase({ name: 'signedOut', said: null });
        endTerminals();
      }
    });
    const unwatch = watchLock({ minutes: () => minutesRef.current, isOpen: () => phaseRef.current.name === 'open', lock: () => void doLock() });
    return () => {
      stop();
      unwatch();
      shut();
    };
    // Once, as the window opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** A sign-in that opened, or waits locked for the vault's password or recovery key, knows whose vault it is from then on. */
  const onSignedIn = (next: SignInStep) => {
    void askDesktop<{ email: string } | null>({ type: 'desktop/start' })
      .then((whose) => {
        if (whose) email.current = whose.email;
      })
      .catch(() => undefined)
      .finally(() => step(next));
  };

  const shown = (() => {
    switch (phase.name) {
      case 'boot':
        return null;
    case 'signedOut':
      return <SignInScreen key={phase.said ?? ''} said={phase.said} onStep={onSignedIn} elsewhere={{ signIn: signInWithBrowser, waiting: DESKTOP_WORDS.browserSignIn }} />;
    case 'secondStep':
      return <SecondStepScreen passkeys={false} onStep={onSignedIn} onCancel={() => void signOut()} />;
    case 'locked':
      return (
        <UnlockScreen
          email={phase.email || email.current}
          onOpen={() => {
            clearLockNote();
            setPhase({ name: 'open' });
          }}
          onSignOut={() => void signOut()}
        />
      );
    case 'open':
      return (
        <Opened
          lockMinutes={lockMinutes}
          onLockMinutes={(minutes) => {
            setLockMinutes(minutes);
            keepLockMinutes(minutes);
          }}
          onLock={() => void doLock()}
          onSignOut={() => void signOut()}
        />
      );
    }
  })();
  return (
    <>
      {shown}
      {question && <QuestionDialog question={question.question} onAnswer={question.answer} />}
    </>
  );
}

/** The open vault, as the worker shows it now: read again at every change it reports; and from its menu, the SSH agent. */
function Opened(props: { lockMinutes: number; onLockMinutes: (minutes: number) => void; onLock: () => void; onSignOut: () => void }) {
  const { status } = useVault();
  const agentShown = useAgentShown();
  const [panel, setPanel] = useState(false);
  if (!status || status.state !== 'unlocked') return null;
  return (
    <>
      <VaultScreen status={status} {...props} more={agentShown ? [{ label: DESKTOP_WORDS.sshAgent, icon: <CodeIcon className="h-4 w-4" />, testId: 'open-ssh-agent', onClick: () => setPanel(true) }] : []} />
      {panel && <AgentPanel onClose={() => setPanel(false)} />}
    </>
  );
}
