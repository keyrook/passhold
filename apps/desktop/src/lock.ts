/**
 * When the desktop app's vault locks (docs/security.md, Passhold for desktop):
 *
 * - idle: no key, click, wheel or touch of the person's own in the window for
 *   the minutes chosen (15 unless chosen; 1 to 240, never "never"). Counted
 *   by clocks, compared at each look: a hidden window's timers are slowed (D0),
 *   so ticks are never counted. A request a program makes by itself never
 *   counts: a `git fetch` every five minutes would hold the vault open for as
 *   long as its owner is away;
 * - the app says so: the screen locked, the computer slept, the session was
 *   switched or disconnected (src-tauri/src/watch.rs), or Lock in the tray.
 *
 * A hidden window does not lock by itself, unlike the web vault's tab: the
 * app goes on behind it, for the SSH agent and the command line to come.
 */
import { listen } from '@tauri-apps/api/event';

/** The event the app sends to lock (src-tauri/src/watch.rs, `LOCK_EVENT`). */
export const LOCK_EVENT = 'passhold:lock';
export const LOCK_CHOICES = [1, 5, 15, 30, 60, 240] as const;
export const DEFAULT_LOCK = 15;
/** Often enough for a lock counted in minutes. */
const LOOK_EVERY = 5_000;
const KEPT_AS = 'passhold.desktop.lockMinutes';

/** The minutes chosen on this computer, kept beside the window's other settings: not secret. */
export function keptLockMinutes(): number {
  try {
    const kept = Number(localStorage.getItem(KEPT_AS));
    return (LOCK_CHOICES as readonly number[]).includes(kept) ? kept : DEFAULT_LOCK;
  } catch {
    return DEFAULT_LOCK;
  }
}

export function keepLockMinutes(minutes: number): void {
  try {
    localStorage.setItem(KEPT_AS, String(minutes));
  } catch {
    // Refused storage: the choice lasts while the app runs.
  }
}

export interface LockWatch {
  minutes(): number;
  isOpen(): boolean;
  lock(why: 'idle' | 'app'): void;
  now?: () => number;
}

/** Starts watching; the function back stops it. */
export function watchLock(watch: LockWatch, target: Window = window): () => void {
  const now = watch.now ?? (() => Date.now());
  let last = now();
  const idleTooLong = () => now() - last > watch.minutes() * 60_000;
  const lockIfOpen = (why: 'idle' | 'app') => {
    if (watch.isOpen()) watch.lock(why);
  };

  // A person's own hand: a script cannot make a trusted event.
  const touched = (event: Event) => {
    if (!event.isTrusted) return;
    if (idleTooLong()) lockIfOpen('idle');
    last = now();
  };
  const look = () => {
    if (idleTooLong()) lockIfOpen('idle');
  };

  const events = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
  for (const type of events) target.addEventListener(type, touched, { capture: true, passive: true });
  const timer = target.setInterval(look, LOOK_EVERY);
  // Opening the window again is when a slowed timer would be late: the clocks are compared at once.
  target.addEventListener('focus', look);
  let unlisten: (() => void) | null = null;
  let stopped = false;
  void listen(LOCK_EVENT, () => lockIfOpen('app')).then((stop) => {
    if (stopped) stop();
    else unlisten = stop;
  });
  return () => {
    stopped = true;
    for (const type of events) target.removeEventListener(type, touched, { capture: true });
    target.removeEventListener('focus', look);
    target.clearInterval(timer);
    unlisten?.();
  };
}
