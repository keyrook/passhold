/**
 * The desktop's own screens, drawn alone for a look by eye (`npm run review
 * -w @passhold/desktop`, scripts/review.ts): each question a program can put
 * to the person, the SSH agent's panel, and the locked vault with each
 * fingerprint, light and dark. Never built into the app: it is served by
 * Vite's own server for the review alone.
 */
import { createRef, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Question } from './doors.js';
import { AgentPanelView, QuestionDialog, type AgentInfo, type AgentStatus } from './Questions.js';
import { UnlockView, type FingerState } from './Unlock.js';
import { DESKTOP_WORDS } from './words.js';
import './desktop.css';

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get('theme') === 'dark' ? 'dark' : 'light';

const caller = { program: 'git', from: 'Terminal', path: '/usr/bin/ssh', pid: 4242 };
const key = { name: 'Deploy key', vault: 'personal', fingerprint: 'SHA256:juEbHbH9LeAcHtUvBJFt3KUAemd4XTI0OyNKlPHk3sI', finger: null };
const QUESTIONS: Record<string, Question> = {
  sign: { kind: 'sign', caller, key, what: 'sign in as "git"', forwarded: null },
  'sign-hello': { kind: 'sign', caller: { program: 'ssh-keygen', from: 'Windows Terminal', path: 'C:\\Windows\\System32\\OpenSSH\\ssh-keygen.exe', pid: 77 }, key: { ...key, finger: 'hello' }, what: 'sign for "git"', forwarded: null },
  'sign-touch': { kind: 'sign', caller: { program: 'git', from: 'Visual Studio Code', path: '/usr/bin/ssh', pid: 4244 }, key: { ...key, finger: 'touch' }, what: 'sign in as "git"', forwarded: null },
  forwarded: { kind: 'sign', caller: { program: 'ssh', from: 'Terminal', path: '/usr/bin/ssh', pid: 4243 }, key, what: 'sign in as "deploy"', forwarded: { hosts: ['build.example.com'] } },
  cli: { kind: 'cli', caller: { program: 'passhold', from: 'Terminal', path: '/usr/local/bin/passhold', pid: 5150 }, checked: true, minutes: 15, finger: null },
  'cli-touch': { kind: 'cli', caller: { program: 'passhold', from: 'Terminal', path: '/opt/homebrew/bin/passhold', pid: 5152 }, checked: true, minutes: 15, finger: 'touch' },
  'cli-linux': { kind: 'cli', caller: { program: 'node', from: 'gnome-terminal-server', path: '/usr/bin/node', pid: 5151 }, checked: false, minutes: 15, finger: null },
};
const listening: AgentStatus = { at: '/home/you/.config/passhold/agent.sock', listening: true, error: null, configured: false, needsConfig: true };
const keys: AgentInfo = { allowed: true, offered: true, keys: [{ name: 'Deploy key', vault: 'personal', fingerprint: key.fingerprint }, { name: 'Family server', vault: 'Family', fingerprint: 'SHA256:mijeB83+A1W4CaNS6HgFORxcoMmC6zVicviXRboagoE' }] };
const PANELS: Record<string, [AgentStatus, AgentInfo]> = {
  panel: [listening, keys],
  'panel-configured': [{ ...listening, configured: true }, keys],
  'panel-windows': [{ ...listening, at: '\\\\.\\pipe\\openssh-ssh-agent', configured: true, needsConfig: false }, keys],
  'panel-taken': [{ ...listening, listening: false, error: 'Another agent already listens at /home/you/.config/passhold/agent.sock: the command line’s own, or another Passhold.' }, { ...keys, keys: [] }],
  'panel-paid': [listening, { allowed: false, offered: true, keys: [] }],
};

/** The locked vault: Touch ID offered after the password, Touch ID on, and what it says when it does not open. */
const kept = { password: true, recoveryKey: false, passkey: false };
const UNLOCKS: Record<string, { finger: FingerState; error?: string; next?: boolean }> = {
  'unlock-touch-offer': { finger: { finger: 'touch', available: true, on: false }, next: true },
  'unlock-touch': { finger: { finger: 'touch', available: true, on: true } },
  // As the screen is once the worker has dropped the retired copy: the password, and Touch ID offered afresh.
  'unlock-touch-gone': { finger: { finger: 'touch', available: true, on: false }, next: true, error: DESKTOP_WORDS['touch:gone'] },
  'unlock-hello-offer': { finger: { finger: 'hello', available: true, on: false } },
  'unlock-none': { finger: { finger: null, available: false, on: false } },
};

const show = params.get('show') ?? 'sign';
const panel = PANELS[show];
const question = QUESTIONS[show];
const unlock = UNLOCKS[show];
const none = () => undefined;
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <div className="h-dvh bg-[var(--kr-page,#faf7f0)] dark:bg-neutral-950" />
    {question && <QuestionDialog question={question} onAnswer={() => undefined} />}
    {panel && <AgentPanelView status={panel[0]} info={panel[1]} busy={false} onConfigure={() => undefined} onClose={() => undefined} />}
    {unlock && (
      <div className="fixed inset-0 overflow-y-auto" data-testid="unlock">
        <UnlockView
          email="you@example.com"
          ways={kept}
          finger={unlock.finger}
          way="password"
          fingerNext={unlock.next ?? false}
          busy={null}
          error={unlock.error ?? null}
          field={createRef<HTMLInputElement>()}
          onSubmit={(event) => event.preventDefault()}
          onFinger={none}
          onStopFinger={none}
          onFingerNext={none}
          onSwitch={none}
          onSignOut={none}
        />
      </div>
    )}
  </StrictMode>,
);
