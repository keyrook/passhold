/**
 * Keyrook's four plans, by the names the account's server gives them
 * (keyrook-account, `apps/server/src/plans.ts`), and what of Passhold each
 * holds. Pages and the service worker ask what a plan allows, never its name,
 * so a feature can move to a free plan here alone. A line that is free stays
 * free for good: what is listed here as paid may become free, never the other
 * way.
 */
export type Plan = 'personal' | 'personal-premium' | 'family' | 'family-premium';

/** What only a paid plan holds in Passhold. */
export type PaidFeature =
  /** Every version of an item, kept as it is edited, with restore. */
  | 'versions'
  /** The command line: `passhold` in a terminal. */
  | 'cli'
  /** Files kept with items, in the Keyrook account (account/files.ts). One that ends keeps what it holds, to open and delete. */
  | 'files'
  /**
   * The breach check of saved passwords. Asked of the plan before anything
   * goes: the first five characters of each password's SHA-1 leave only for a
   * plan that holds it, never to learn from the server's refusal.
   */
  | 'breach'
  /** Send: a link to a text, files, or a copy of a login. Asked before a copy's proof, and before anything is sealed. */
  | 'send'
  /** 2FA codes beside logins, from the link with Keyrook Authenticator. One that ends keeps every code in Authenticator. */
  | 'codes'
  /** Emergency access: naming someone who may ask for the vault. Whoever is named reads it on any plan. */
  | 'emergency';

const PAID: readonly Plan[] = ['personal-premium', 'family-premium'];

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** What a plan allows for one Send (mirrors `keyrook-account`, `apps/server/src/plans.ts`). */
export interface SendLimits {
  active: number;
  maxOpens: number;
  maxLifetimeMs: number;
  files: boolean;
}

export function planAllows(plan: Plan, feature: PaidFeature): boolean {
  if (feature === 'send') return true;
  return PAID.includes(plan);
}

/** Limits on a Send for this plan: free accounts can send text and login copies up to 7 days and 10 opens; files and longer lifetimes are Premium. */
export function sendLimits(plan: Plan): SendLimits {
  return PAID.includes(plan)
    ? { active: 100, maxOpens: 100, maxLifetimeMs: 30 * DAY, files: true }
    : { active: 10, maxOpens: 10, maxLifetimeMs: 7 * DAY, files: false };
}

/**
 * The plan `GET /account/billing` says the person is on: paid when their own
 * plan is, which the server counts as paid when a family they are in pays.
 * Anything else is the free plan.
 */
export function planFromBilling(view: { personal?: unknown }): Plan {
  return view.personal === 'paid' ? 'personal-premium' : 'personal';
}

/**
 * Whether the account's server sells plans now (`GET /account/billing`'s
 * `offered`). Until it does, Passhold shows nothing of what only a paid plan
 * holds — neither the feature nor a word that it could be bought — while a
 * plan held from before is honoured either way. Anything but a plain yes is
 * no: a server from before billing, or one that cannot say, sells nothing.
 */
export function plansOfferedFromBilling(view: { offered?: unknown }): boolean {
  return view.offered === true;
}

/**
 * Whether the account's server makes Sends, and takes files in them
 * (`GET /providers`'s `send` and `sendFiles`). A server that keeps Send off
 * answers every call to `/sends` with "not offered", whatever the plan, so
 * Passhold shows no Send at all until it says yes. Anything but a plain yes
 * is no: a server from before the flags, or one that cannot say, offers none.
 */
export function sendOfferedFromProviders(view: { send?: unknown; sendFiles?: unknown }): { send: boolean; sendFiles: boolean } {
  const send = view.send === true;
  return { send, sendFiles: send && view.sendFiles === true };
}

/**
 * A plan as the server named it, or the free one for anything else: a plan
 * Passhold does not know of opens nothing, rather than everything.
 */
export function readPlan(value: unknown): Plan {
  return value === 'personal-premium' || value === 'family' || value === 'family-premium' ? value : 'personal';
}
