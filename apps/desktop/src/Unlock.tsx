/**
 * The vault locked. Kept on this computer, it opens here with the account's
 * password, or with the fingerprint where its owner turned it on — Touch ID
 * on a Mac, Windows Hello on Windows — with no network (src/vault.ts). Not
 * kept (an account with no password, signed in with Google or GitHub), it
 * opens as the web vault's does, with the account's password or recovery
 * key, which the server must answer.
 *
 * Unlike the web vault's tab, wrong passwords sign nothing out: signing out
 * would take the vault off this computer, and someone guessing at the file
 * itself is not slowed by a screen. The file's strength is the password's.
 */
import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { PasswordInput } from '../../extension/src/popup/PasswordInput.js';
import { BackgroundError } from '../../extension/src/lib/messaging.js';
import { FingerprintIcon } from '../../extension/src/ui/icons.js';
import { Button, Callout, Spinner } from '../../extension/src/ui/primitives.js';
import { ask } from '../../web/src/client.js';
import type { SignInStep, Ways } from '../../web/src/protocol.js';
import { Card, useSay } from '../../web/src/ui.js';
import { fill, WORDS } from '../../web/src/words.js';
import { askDesktop } from './ask.js';
import type { Finger, FingerFailed } from './vault.js';
import { DESKTOP_WORDS, fingerSaid, TOUCH_GONE } from './words.js';

/** What a wrong password or recovery key comes back as. */
const WRONG = new Set(['error.accountKeyWrong', 'error.accountKitNotThis', 'error.accountKitShape']);

/** Which fingerprint this system has, whether it can be asked now, and whether it opens this vault. */
export interface FingerState {
  finger: Finger | null;
  available: boolean;
  on: boolean;
}

const failedOf = (said: unknown): string | null => (said && typeof said === 'object' && 'failed' in said ? String((said as FingerFailed).failed) : null);

/** Each fingerprint's own words. */
function fingerWords(finger: Finger | null) {
  return finger === 'touch'
    ? { unlock: DESKTOP_WORDS.unlockTouch, nextTime: DESKTOP_WORDS.touchNextTime, stop: DESKTOP_WORDS.touchStop, note: DESKTOP_WORDS.touchNote }
    : { unlock: DESKTOP_WORDS.unlockHello, nextTime: DESKTOP_WORDS.helloNextTime, stop: DESKTOP_WORDS.helloStop, note: DESKTOP_WORDS.helloNote };
}

export function UnlockScreen({ email, onOpen, onSignOut }: { email: string; onOpen: () => void; onSignOut: () => void }) {
  const say = useSay();
  const [ways, setWays] = useState<Ways | null>(null);
  const [finger, setFinger] = useState<FingerState | null>(null);
  const [way, setWay] = useState<'password' | 'recoveryKey'>('password');
  const [fingerNext, setFingerNext] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void Promise.all([
      ask<Ways>({ type: 'web/ways' }).catch(() => ({ password: true, recoveryKey: true, passkey: false })),
      askDesktop<FingerState>({ type: 'desktop/finger' }).catch(() => ({ finger: null, available: false, on: false })),
    ]).then(([answer, found]) => {
      setWays(answer);
      if (!answer.password) setWay('recoveryKey');
      setFinger(found);
    });
  }, []);

  const failed = (caught: unknown) => {
    setError(caught instanceof BackgroundError && caught.key && WRONG.has(caught.key) ? DESKTOP_WORDS.wrongPassword : say(caught));
    setBusy(null);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const typed = field.current?.value ?? '';
    if (!typed) return;
    setBusy('typed');
    setError(null);
    void ask<SignInStep>(way === 'password' ? { type: 'web/unlock', password: typed } : { type: 'web/unlockRecoveryKey', recoveryKey: typed })
      .then(async () => {
        if (field.current) field.current.value = '';
        // The password just typed is the proof a new way in asks for; a fingerprint that says no leaves the vault open all the same.
        if (fingerNext && way === 'password') await askDesktop({ type: 'desktop/fingerOn', password: typed }).catch(() => undefined);
        onOpen();
      })
      .catch(failed);
  };

  const withFinger = () => {
    setBusy('finger');
    setError(null);
    void askDesktop<SignInStep | FingerFailed>({ type: 'desktop/fingerUnlock' })
      .then((said) => {
        const why = failedOf(said);
        if (why === null) return onOpen();
        // The worker dropped a copy no finger can open again: the password opens, and Touch ID, which its owner
        // had on, is offered afresh already ticked, so the password typed next turns it on again as its words say.
        if (why === TOUCH_GONE) {
          setFinger((now) => (now ? { ...now, on: false } : now));
          setFingerNext(true);
          // The button just pressed is gone with it: the field it points to takes the keys.
          requestAnimationFrame(() => field.current?.focus());
        }
        setError(fingerSaid(why));
        setBusy(null);
      })
      .catch(failed);
  };

  const stopFinger = () => void askDesktop({ type: 'desktop/fingerOff' }).then(() => setFinger((now) => (now ? { ...now, on: false } : now)));

  const signOut = () => {
    setBusy('out');
    onSignOut();
  };

  if (!ways || !finger) return null;
  return (
    <UnlockView
      email={email}
      ways={ways}
      finger={finger}
      way={way}
      fingerNext={fingerNext}
      busy={busy}
      error={error}
      field={field}
      onSubmit={submit}
      onFinger={withFinger}
      onStopFinger={stopFinger}
      onFingerNext={setFingerNext}
      onSwitch={() => setWay(way === 'password' ? 'recoveryKey' : 'password')}
      onSignOut={signOut}
    />
  );
}

type Busy = 'typed' | 'finger' | 'out' | null;

/** The screen as it is drawn, from what the worker said: apart, so the review draws it too (src/review.tsx). */
export function UnlockView(props: {
  email: string;
  ways: Ways;
  finger: FingerState;
  way: 'password' | 'recoveryKey';
  fingerNext: boolean;
  busy: Busy;
  error: string | null;
  field: RefObject<HTMLInputElement>;
  onSubmit: (event: FormEvent) => void;
  onFinger: () => void;
  onStopFinger: () => void;
  onFingerNext: (on: boolean) => void;
  onSwitch: () => void;
  onSignOut: () => void;
}) {
  const { email, ways, finger, way, fingerNext, busy, error, field } = props;
  const words = fingerWords(finger.finger);
  return (
    <Card>
      <div className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold">{WORDS.lockedTitle}</h1>
        <p className="truncate text-[14px] text-neutral-600 dark:text-neutral-400">{fill(WORDS.lockedAs, { email })}</p>
      </div>
      {!ways.password && <p className="text-[14px] leading-relaxed text-neutral-700 dark:text-neutral-300">{WORDS.noPasswordNoPasskeyBody}</p>}
      {error && <Callout tone="danger">{error}</Callout>}
      {finger.on && (
        <Button variant="primary" className="w-full" disabled={busy !== null} onClick={props.onFinger} data-testid="unlock-finger">
          {busy === 'finger' ? <Spinner /> : <FingerprintIcon className="h-[18px] w-[18px]" />}
          {words.unlock}
        </Button>
      )}
      <form className="flex flex-col gap-3" onSubmit={props.onSubmit}>
        <label className="flex flex-col gap-1.5">
          <span className="text-[13px] font-medium text-neutral-700 dark:text-neutral-300">{way === 'password' ? WORDS.password : WORDS.recoveryKey}</span>
          <PasswordInput
            key={way}
            ref={field}
            name={way === 'password' ? 'password' : 'recovery-key'}
            autoComplete="off"
            autoCapitalize="off"
            className={way === 'recoveryKey' ? 'font-mono' : undefined}
            autoFocus={!finger.on}
          />
        </label>
        {way === 'password' && finger.available && !finger.on && (
          <label className="flex items-start gap-2 text-[13px] text-neutral-700 dark:text-neutral-300">
            <input type="checkbox" className="mt-0.5" checked={fingerNext} onChange={(event) => props.onFingerNext(event.target.checked)} data-testid="finger-next" />
            <span>
              {words.nextTime}
              <span className="block text-neutral-600 dark:text-neutral-400">{words.note}</span>
            </span>
          </label>
        )}
        <Button type="submit" variant={finger.on ? 'secondary' : 'primary'} className="w-full" disabled={busy !== null}>
          {busy === 'typed' ? (
            <>
              <Spinner /> {WORDS.opening}
            </>
          ) : (
            WORDS.unlock
          )}
        </Button>
      </form>
      <div className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
        {ways.password && ways.recoveryKey ? (
          <button type="button" className="min-h-11 text-neutral-700 underline dark:text-neutral-300" onClick={props.onSwitch}>
            {way === 'password' ? WORDS.useRecoveryKey : WORDS.usePassword}
          </button>
        ) : finger.on ? (
          <button type="button" className="min-h-11 text-neutral-700 underline dark:text-neutral-300" onClick={props.onStopFinger}>
            {words.stop}
          </button>
        ) : (
          <span />
        )}
        <button type="button" className="min-h-11 text-neutral-700 underline dark:text-neutral-300" disabled={busy !== null} onClick={props.onSignOut} data-testid="sign-out">
          {WORDS.signOut}
        </button>
      </div>
    </Card>
  );
}
