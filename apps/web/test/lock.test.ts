/**
 * When the web vault locks (src/lock.ts), held to the clock: a tab left
 * hidden locks while it is still hidden, wherever the browser runs a hidden
 * tab's timers, and is compared again as it is shown, where it froze them.
 * Nobody has to show the tab again for its keys to go.
 */
import { describe, expect, it } from 'vitest';
import { HIDDEN_GRACE, watchLock } from '../src/lock.js';

/** A window as the lock watches one: its events, its one interval and whether the tab is hidden, run by hand. */
function fakeWindow() {
  const on = new Map<string, Set<(event: Event) => void>>();
  const onDocument = new Map<string, Set<(event: Event) => void>>();
  const add = (map: typeof on) => (type: string, listener: (event: Event) => void) => void (map.get(type) ?? map.set(type, new Set()).get(type)!).add(listener);
  const remove = (map: typeof on) => (type: string, listener: (event: Event) => void) => void map.get(type)?.delete(listener);
  let interval: (() => void) | null = null;
  const document = { visibilityState: 'visible' as DocumentVisibilityState, addEventListener: add(onDocument), removeEventListener: remove(onDocument) };
  const target = {
    document,
    addEventListener: add(on),
    removeEventListener: remove(on),
    setInterval: (run: () => void) => ((interval = run), 1),
    clearInterval: () => void (interval = null),
  };
  const fire = (map: typeof on, type: string, event: Partial<Event> & Record<string, unknown> = {}) => {
    for (const listener of map.get(type) ?? []) listener({ isTrusted: true, ...event } as unknown as Event);
  };
  return {
    target: target as unknown as Window,
    hide: () => {
      document.visibilityState = 'hidden';
      fire(onDocument, 'visibilitychange');
    },
    show: () => {
      document.visibilityState = 'visible';
      fire(onDocument, 'visibilitychange');
    },
    tick: () => interval?.(),
    touch: () => fire(on, 'pointerdown'),
  };
}

function watched(minutes = 15) {
  let clock = 1_000_000;
  const locked: string[] = [];
  let open = true;
  const window = fakeWindow();
  const stop = watchLock(
    {
      minutes: () => minutes,
      isOpen: () => open,
      lock: (why) => {
        locked.push(why);
        open = false;
      },
      now: () => clock,
    },
    window.target,
  );
  return { ...window, locked, stop, reopen: () => void (open = true), pass: (ms: number) => void (clock += ms) };
}

describe('a hidden tab', () => {
  it('locks once it has been hidden past the minute, while it is still hidden: nobody has to show it again', () => {
    const tab = watched();
    tab.hide();
    // A hidden tab's timers run slowed, once a minute in Chrome after five minutes: each is enough.
    tab.pass(HIDDEN_GRACE / 2);
    tab.tick();
    expect(tab.locked).toEqual([]);
    tab.pass(HIDDEN_GRACE / 2 + 1_000);
    tab.tick();
    expect(tab.locked).toEqual(['hidden']);
  });

  it('locks after the idle minutes while hidden too, even under a minute hidden', () => {
    const tab = watched(1);
    tab.pass(50_000);
    tab.hide();
    tab.pass(15_000);
    tab.tick();
    expect(tab.locked).toEqual(['idle']);
  });

  it('is compared again as it is shown, where the browser froze its timers', () => {
    const tab = watched();
    tab.hide();
    tab.pass(HIDDEN_GRACE * 8);
    tab.show();
    expect(tab.locked).toEqual(['hidden']);
  });

  it('stays open for less than the minute, shown or not', () => {
    const tab = watched();
    tab.hide();
    tab.pass(HIDDEN_GRACE - 1_000);
    tab.tick();
    tab.show();
    tab.tick();
    expect(tab.locked).toEqual([]);
  });

  it('counts the minute from when it was hidden, not from before', () => {
    const tab = watched();
    tab.pass(HIDDEN_GRACE * 5);
    tab.touch();
    tab.hide();
    tab.pass(HIDDEN_GRACE - 1_000);
    tab.tick();
    expect(tab.locked).toEqual([]);
  });
});
