/**
 * Passhold's key as the account's root vouches for it, above the list
 * (`AccountView.key`).
 *
 * `unconfirmed`: the key came from the server's box with no word of the
 * root's for it, so it may be one the server chose. The vault shows what it
 * opens and changes nothing. A Passhold that holds the key confirms it at its
 * next sign-in; or the person, if they use Passhold nowhere else, secures it
 * here: a new key, made and bound here, every item moved under it.
 *
 * `replace`: the account asked for a new key, and nothing is written until
 * the person provides what opens the account's root (passkey, password, or
 * recovery key), so that it can be made.
 */
import { useEffect, useState } from 'react';
import { useT } from '../i18n/react.js';
import { send, type AccountPasskeyPrf, type AccountView, type KeySecureView } from '../lib/messaging.js';
import { useAction } from './hooks.js';
import { KeyIcon } from './icons.js';
import { Button, Callout, Field, Spinner } from './primitives.js';

export type TouchRootPasskey = (credentialIds: readonly string[]) => Promise<AccountPasskeyPrf>;

export function KeyNotices({
  account,
  touchPasskey,
}: {
  account: AccountView | null | undefined;
  touchPasskey?: TouchRootPasskey;
}) {
  if (!account || account.key === 'bound') return null;
  return (
    <div data-testid="key-notices">
      {account.key === 'replace' ? (
        <ReplaceKey account={account} touchPasskey={touchPasskey} />
      ) : (
        <Unconfirmed account={account} touchPasskey={touchPasskey} />
      )}
    </div>
  );
}

/** Reads the account's unlocking passkey ids when this surface can touch account passkeys. */
function useRootPasskeys(enabled: boolean): string[] {
  const [ids, setIds] = useState<string[]>([]);
  useEffect(() => {
    if (!enabled) {
      setIds([]);
      return;
    }
    let alive = true;
    void send({ type: 'key/passkeys' }).then(
      ({ credentialIds }) => {
        if (alive) setIds(credentialIds);
      },
      () => {
        if (alive) setIds([]);
      },
    );
    return () => {
      alive = false;
    };
  }, [enabled]);
  return ids;
}

/** What opens the account, typed here: its password, or its recovery key — or a passkey for accounts with one. */
interface Typed {
  password?: string;
  recoveryKey?: string;
}

function Secret({ account, onChange, disabled }: { account: AccountView; onChange: (typed: Typed) => void; disabled: boolean }) {
  const t = useT();
  const [recovery, setRecovery] = useState(account.passwordless);
  const [value, setValue] = useState('');
  const set = (next: string, asRecovery = recovery) => {
    setValue(next);
    onChange(asRecovery ? { recoveryKey: next } : { password: next });
  };
  return (
    <span className="flex w-full flex-col gap-1.5">
      {recovery ? (
        <Field
          label={t('unlock.recoveryKey')}
          className="font-mono"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          value={value}
          disabled={disabled}
          onChange={(event) => set(event.target.value)}
          data-testid="key-recovery"
        />
      ) : (
        <Field
          label={t('account.password')}
          type="password"
          autoComplete="current-password"
          value={value}
          disabled={disabled}
          onChange={(event) => set(event.target.value)}
          data-testid="key-password"
        />
      )}
      {!account.passwordless && (
        <button
          type="button"
          className="self-start text-[12px] font-medium underline"
          onClick={() => {
            setRecovery(!recovery);
            set('', !recovery);
          }}
        >
          {recovery ? t('key.usePassword') : t('unlock.useRecoveryKey')}
        </button>
      )}
    </span>
  );
}

function Unconfirmed({ account, touchPasskey }: { account: AccountView; touchPasskey?: TouchRootPasskey }) {
  const t = useT();
  const [view, setView] = useState<KeySecureView | null>(null);
  const [typed, setTyped] = useState<Typed>({});
  const { busy, error, run } = useAction();
  const passkeyIds = useRootPasskeys(Boolean(touchPasskey) && view !== null && view.skipped === 0);
  const ends = view !== null && (view.agents || view.link);
  const secure = (andEnd: boolean) => void run(() => send({ type: 'key/secure', ...typed, andEnd }));
  const secureWithPasskey = (andEnd: boolean) =>
    void run(async () => {
      if (!touchPasskey) return;
      const passkey = await touchPasskey(passkeyIds);
      await send({ type: 'key/secure', passkey, andEnd });
    });
  return (
    <Callout tone="warning">
      <span className="flex flex-col items-start gap-2">
        <span className="font-medium">{t('key.unconfirmedTitle')}</span>
        <span>{t('key.unconfirmedBody')}</span>
        {view === null ? (
          <>
            <span>{t('key.secureOffer')}</span>
            <Button size="sm" disabled={busy} onClick={() => void run(async () => setView(await send({ type: 'key/secureView' })))} data-testid="key-secure-open">
              {busy ? <Spinner /> : t('key.secure')}
            </Button>
          </>
        ) : view.skipped > 0 ? (
          <span data-testid="key-secure-skipped">{t('key.secureSkipped', { count: view.skipped })}</span>
        ) : (
          <span className="flex w-full flex-col gap-2" data-testid="key-secure">
            <span>{t('key.secureBody')}</span>
            {view.agents && <span>{t('key.secureEndsAgents')}</span>}
            {view.link && <span>{view.linkUnread ? t('key.secureEndsLinkUnread') : t('key.secureEndsLink')}</span>}
            {touchPasskey && passkeyIds.length > 0 && (
              <Button
                size="sm"
                variant={ends ? 'danger' : 'primary'}
                disabled={busy}
                onClick={() => secureWithPasskey(ends)}
                data-testid="key-secure-passkey"
              >
                {busy ? <Spinner /> : <KeyIcon className="h-3.5 w-3.5" />}
                {t('key.usePasskey')}
              </Button>
            )}
            <Secret account={account} onChange={setTyped} disabled={busy} />
            <span className="flex flex-wrap gap-1.5">
              <Button
                size="sm"
                variant={ends ? 'danger' : 'primary'}
                disabled={busy || !(typed.password || typed.recoveryKey)}
                onClick={() => secure(ends)}
                data-testid="key-secure-go"
              >
                {busy ? <Spinner /> : ends ? t('key.secureAndEnd') : t('key.secure')}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setView(null)}>
                {t('common.cancel')}
              </Button>
            </span>
          </span>
        )}
        {error && <span className="text-red-700 dark:text-red-300">{error}</span>}
      </span>
    </Callout>
  );
}

function ReplaceKey({ account, touchPasskey }: { account: AccountView; touchPasskey?: TouchRootPasskey }) {
  const t = useT();
  const [typed, setTyped] = useState<Typed>({});
  const { busy, error, run } = useAction();
  const passkeyIds = useRootPasskeys(Boolean(touchPasskey));
  const replaceWithPasskey = () =>
    void run(async () => {
      if (!touchPasskey) return;
      const passkey = await touchPasskey(passkeyIds);
      await send({ type: 'key/replace', passkey });
    });
  return (
    <Callout tone="warning">
      <span className="flex w-full flex-col items-start gap-2" data-testid="key-replace">
        <span className="font-medium">{t('key.replaceTitle')}</span>
        <span>{t('key.replaceBody')}</span>
        {touchPasskey && passkeyIds.length > 0 && (
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={replaceWithPasskey}
            data-testid="key-replace-passkey"
          >
            {busy ? <Spinner /> : <KeyIcon className="h-3.5 w-3.5" />}
            {t('key.usePasskey')}
          </Button>
        )}
        <Secret account={account} onChange={setTyped} disabled={busy} />
        <Button
          size="sm"
          variant="primary"
          disabled={busy || !(typed.password || typed.recoveryKey)}
          onClick={() => void run(() => send({ type: 'key/replace', ...typed }))}
          data-testid="key-replace-go"
        >
          {busy ? <Spinner /> : t('key.replace')}
        </Button>
        {error && <span className="text-red-700 dark:text-red-300">{error}</span>}
      </span>
    </Callout>
  );
}
