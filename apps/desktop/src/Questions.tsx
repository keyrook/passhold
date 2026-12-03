/**
 * What the window shows for the doors (src/doors.ts): the question a program
 * puts to the person — a signature, or a terminal's unlock — and the SSH
 * agent's panel, from the vault's menu.
 *
 * A question names who asks by the system's word (the program, the app it
 * runs in, where it is on disk), never by the request; the key by its name,
 * its vault and its fingerprint; and a forwarded agent by its hosts. Deny is
 * where the focus starts, and Escape is a no: a key pressed by accident
 * allows nothing.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { FingerprintIcon, KeyIcon } from '../../extension/src/ui/icons.js';
import { Button, Callout, Spinner } from '../../extension/src/ui/primitives.js';
import { fill } from '../../web/src/words.js';
import { askDesktop } from './ask.js';
import type { Answer, Question } from './doors.js';
import { DESKTOP_WORDS } from './words.js';

/** A card over the window, for one thing at a time. */
function Over({ label, children, onEscape }: { label: string; children: ReactNode; onEscape: () => void }) {
  useEffect(() => {
    const escape = (event: KeyboardEvent) => event.key === 'Escape' && onEscape();
    addEventListener('keydown', escape);
    return () => removeEventListener('keydown', escape);
  }, [onEscape]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-neutral-950/40 p-4" role="presentation">
      <div role="alertdialog" aria-modal="true" aria-label={label} className="flex max-h-full w-full max-w-[30rem] flex-col gap-4 overflow-y-auto rounded-2xl border border-neutral-200 bg-white p-5 shadow-xl dark:border-neutral-800 dark:bg-neutral-900">
        {children}
      </div>
    </div>
  );
}

/** Who asks: the program, the app it was started from, and where it is on disk. */
function Who({ caller }: { caller: Question['caller'] }) {
  return (
    <div className="flex flex-col gap-0.5 text-[13px] text-neutral-600 dark:text-neutral-400">
      {caller.from && <span>{fill(DESKTOP_WORDS.from, { app: caller.from })}</span>}
      {caller.path && <span className="truncate font-mono text-[12px]" title={caller.path}>{caller.path}</span>}
    </div>
  );
}

export function QuestionDialog({ question, onAnswer }: { question: Question; onAnswer: (answer: Answer) => void }) {
  const [untilLock, setUntilLock] = useState(false);
  const deny = useRef<HTMLButtonElement>(null);
  useEffect(() => deny.current?.focus(), [question]);
  const no = () => onAnswer({ allow: false });
  const finger = question.kind === 'sign' ? question.key.finger : question.finger;
  // Where the fingerprint opens the vault, it is the answer: said before the button is pressed.
  const next = finger && (
    <p className="flex items-center gap-2 text-[13px] text-neutral-600 dark:text-neutral-400">
      <FingerprintIcon className="h-4 w-4" /> {finger === 'touch' ? DESKTOP_WORDS.touchNext : DESKTOP_WORDS.helloNext}
    </p>
  );

  if (question.kind === 'cli') {
    return (
      <Over label={DESKTOP_WORDS.cliTitle} onEscape={no}>
        <h2 className="text-lg font-semibold">{DESKTOP_WORDS.cliTitle}</h2>
        <Who caller={question.caller} />
        <p className="text-[14px] leading-relaxed">{fill(DESKTOP_WORDS.cliBody, { program: question.caller.program, minutes: question.minutes })}</p>
        <Callout tone={question.checked ? 'info' : 'warning'}>{question.checked ? DESKTOP_WORDS.cliChecked : DESKTOP_WORDS.cliUnchecked}</Callout>
        {next}
        <div className="flex flex-wrap justify-end gap-2">
          <Button ref={deny} variant="secondary" onClick={no} data-testid="door-deny">{DESKTOP_WORDS.deny}</Button>
          <Button variant="primary" onClick={() => onAnswer({ allow: true, untilLock: false })} data-testid="door-allow">{DESKTOP_WORDS.cliAllow}</Button>
        </div>
      </Over>
    );
  }

  const title = fill(DESKTOP_WORDS.signTitle, { program: question.caller.program });
  return (
    <Over label={title} onEscape={no}>
      <h2 className="text-lg font-semibold">{title}</h2>
      <Who caller={question.caller} />
      <div className="flex flex-col gap-1.5">
        <p className="text-[14px]">{fill(DESKTOP_WORDS.signWhat, { what: question.what })}</p>
        <div className="flex items-start gap-2 rounded-xl bg-neutral-100 px-3 py-2.5 dark:bg-neutral-800">
          <KeyIcon className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="flex min-w-0 flex-col">
            <span className="truncate text-[14px] font-medium">{question.key.name}</span>
            <span className="text-[12px] text-neutral-600 dark:text-neutral-400">{question.key.vault}</span>
            {/* Whole, never cut: it is what a person compares with ssh-keygen -l. */}
            <span className="break-all font-mono text-[12px] text-neutral-600 dark:text-neutral-400">{question.key.fingerprint}</span>
          </div>
        </div>
      </div>
      {question.forwarded && <Callout tone="warning">{fill(DESKTOP_WORDS.forwarded, { hosts: question.forwarded.hosts.join(', ') })}</Callout>}
      {!question.forwarded && (
        <label className="flex items-start gap-2 text-[13px] text-neutral-700 dark:text-neutral-300">
          <input type="checkbox" className="mt-0.5" checked={untilLock} onChange={(event) => setUntilLock(event.target.checked)} data-testid="door-until-lock" />
          <span>{fill(DESKTOP_WORDS.untilLock, { program: question.caller.program })}</span>
        </label>
      )}
      {next}
      <div className="flex flex-wrap justify-end gap-2">
        <Button ref={deny} variant="secondary" onClick={no} data-testid="door-deny">{DESKTOP_WORDS.deny}</Button>
        <Button variant="primary" onClick={() => onAnswer({ allow: true, untilLock: untilLock && !question.forwarded })} data-testid="door-allow">{DESKTOP_WORDS.allow}</Button>
      </div>
    </Over>
  );
}

export interface AgentStatus {
  at: string;
  listening: boolean;
  error: string | null;
  configured: boolean;
  needsConfig: boolean;
}

export interface AgentInfo {
  allowed: boolean;
  offered: boolean;
  keys: { name: string; vault: string; fingerprint: string }[];
}

/** Whether the vault's menu names the agent: on a plan that holds it, or where the server sells one (nothing of a paid plan shows before). */
export function useAgentShown(): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    void askDesktop<AgentInfo | null>({ type: 'desktop/agentInfo' })
      .then((info) => setShown(Boolean(info && (info.allowed || info.offered))))
      .catch(() => setShown(false));
  }, []);
  return shown;
}

export function AgentPanel({ onClose }: { onClose: () => void }) {
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [info, setInfo] = useState<AgentInfo | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void invoke<AgentStatus>('agent_status').then(setStatus).catch(() => undefined);
    void askDesktop<AgentInfo | null>({ type: 'desktop/agentInfo' }).then(setInfo).catch(() => undefined);
  }, []);
  // Only on this click: the app writes into ~/.ssh/config nothing its owner did not ask for.
  const configure = (on: boolean) => {
    setBusy(true);
    void invoke<AgentStatus>('agent_configure', { on })
      .then(setStatus)
      .catch(() => undefined)
      .finally(() => setBusy(false));
  };
  return <AgentPanelView status={status} info={info} busy={busy} onConfigure={configure} onClose={onClose} />;
}

/** The panel as it is drawn, from what the app and the worker said: apart, so the review draws it too (src/review.tsx). */
export function AgentPanelView({ status, info, busy, onConfigure, onClose }: { status: AgentStatus | null; info: AgentInfo | null; busy: boolean; onConfigure: (on: boolean) => void; onClose: () => void }) {
  const configure = onConfigure;
  return (
    <Over label={DESKTOP_WORDS.agentTitle} onEscape={onClose}>
      <h2 className="text-lg font-semibold">{DESKTOP_WORDS.agentTitle}</h2>
      <p className="text-[14px] leading-relaxed text-neutral-700 dark:text-neutral-300">{DESKTOP_WORDS.agentIntro}</p>
      {!status || !info ? (
        <Spinner />
      ) : !info.allowed ? (
        <Callout tone="info">{info.offered ? DESKTOP_WORDS.agentPaid : DESKTOP_WORDS.agentNotHere}</Callout>
      ) : (
        <>
          {status.listening ? (
            <div className="flex flex-col gap-1">
              <span className="text-[13px] font-medium">{DESKTOP_WORDS.agentAt}</span>
              <code className="break-all rounded-lg bg-neutral-100 px-2 py-1.5 font-mono text-[12px] dark:bg-neutral-800" data-testid="agent-at">{status.at}</code>
            </div>
          ) : (
            <Callout tone="warning">{status.error ? fill(DESKTOP_WORDS.agentNotListening, { error: status.error }) : DESKTOP_WORDS.agentOff}</Callout>
          )}
          <div className="flex flex-col gap-1.5">
            <span className="text-[13px] font-medium">{DESKTOP_WORDS.agentKeys}</span>
            {info.keys.length ? (
              <ul className="flex flex-col gap-1.5" data-testid="agent-keys">
                {info.keys.map((key) => (
                  <li key={key.fingerprint} className="flex items-start gap-2 rounded-xl bg-neutral-100 px-3 py-2 dark:bg-neutral-800">
                    <KeyIcon className="mt-0.5 h-4 w-4 shrink-0" />
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate text-[14px]">{key.name}</span>
                      <span className="text-[12px] text-neutral-600 dark:text-neutral-400">{key.vault}</span>
                      <span className="break-all font-mono text-[12px] text-neutral-600 dark:text-neutral-400">{key.fingerprint}</span>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-[13px] text-neutral-600 dark:text-neutral-400">{DESKTOP_WORDS.agentNoKeys}</p>
            )}
          </div>
          {status.listening &&
            (!status.needsConfig ? (
              <p className="text-[13px] text-neutral-600 dark:text-neutral-400">{DESKTOP_WORDS.agentWindows}</p>
            ) : status.configured ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[13px] text-neutral-600 dark:text-neutral-400">{DESKTOP_WORDS.agentConfigured}</p>
                <Button variant="ghost" disabled={busy} onClick={() => configure(false)} data-testid="agent-unconfigure">{DESKTOP_WORDS.agentUnconfigure}</Button>
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                <Button variant="secondary" disabled={busy} onClick={() => configure(true)} data-testid="agent-configure">{DESKTOP_WORDS.agentConfigure}</Button>
                <p className="text-[12px] text-neutral-600 dark:text-neutral-400">{DESKTOP_WORDS.agentConfigureNote}</p>
              </div>
            ))}
          <p className="text-[13px] text-neutral-600 dark:text-neutral-400">{DESKTOP_WORDS.agentCli}</p>
        </>
      )}
      <div className="flex justify-end">
        <Button variant="primary" onClick={onClose} autoFocus>{DESKTOP_WORDS.close}</Button>
      </div>
    </Over>
  );
}
