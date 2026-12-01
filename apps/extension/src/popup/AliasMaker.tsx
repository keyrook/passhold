import { useEffect, useState, type KeyboardEvent } from 'react';
import { ALIAS_PROVIDERS, aliasKeyLooksRight, aliasSite, type AliasProviderId } from '@passhold/core';
import { useT } from '../i18n/react.js';
import { BackgroundError, send, type AliasView } from '../lib/messaging.js';
import { currentHost } from '../ui/host.js';
import { useAction } from '../ui/hooks.js';
import { ExternalIcon } from '../ui/icons.js';
import { Button, Callout, cx } from '../ui/primitives.js';
import { PasswordInput } from './PasswordInput.js';

/**
 * A new email alias for the login being edited, from the person's own alias
 * service (packages/core/src/alias.ts): chosen here, asked for by the service
 * worker with the key kept in the vault — or one pasted here, kept once the
 * service takes it — and handed to the form's username field by `onAlias`.
 * The worker makes the call and answers with the alias alone; this screen
 * asks only which services hold a key (`alias/view`). Nothing goes to a
 * service until its button is pressed, and what goes is said beside it.
 */
export function AliasMaker({ urls, onAlias }: { urls: readonly string[]; onAlias: (alias: string) => void }) {
  const t = useT();
  const host = currentHost();
  const offered = ALIAS_PROVIDERS.filter((provider) => host.aliases.includes(provider.id));
  const [view, setView] = useState<AliasView | null>(null);
  const [chosen, setChosen] = useState<AliasProviderId>(offered[0]!.id);
  const [key, setKey] = useState('');
  // A key the service refused: a new one is asked for in its place.
  const [refused, setRefused] = useState<AliasProviderId | null>(null);
  const { busy, error, setError, run } = useAction();

  // Drawn once it is known which services hold a key, never first without and then with a field.
  useEffect(() => {
    void send({ type: 'alias/view' }).then(
      (answer) => {
        if (answer.last && offered.some((provider) => provider.id === answer.last)) setChosen(answer.last);
        setView(answer);
      },
      () => setView({ keys: [], last: null }),
    );
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (!view) return null;
  const provider = offered.find((entry) => entry.id === chosen)!;
  const service = provider.name;
  const needsKey = refused === chosen || !view.keys.includes(chosen);
  const site = aliasSite(urls);

  const choose = (id: AliasProviderId) => {
    setChosen(id);
    setKey('');
    setError(null);
  };

  const make = () =>
    void run(async () => {
      if (needsKey && !aliasKeyLooksRight(key)) throw new BackgroundError('not a key', 'error.aliasKeyWrong', { service });
      // Asked first, on the click itself: the browser asks only while it is fresh.
      if (!(await host.allowAlias(provider.origin))) throw new BackgroundError('not allowed', 'error.aliasPermission', { service });
      try {
        const { alias } = await send({ type: 'alias/create', provider: chosen, urls: [...urls], ...(needsKey ? { key } : {}) });
        setKey('');
        setRefused(null);
        onAlias(alias);
      } catch (caught) {
        if (caught instanceof BackgroundError && caught.key === 'error.aliasKeyWrong') setRefused(chosen);
        throw caught;
      }
    });

  // Enter in the key's field asks for the alias; it must not send the login's form around it.
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (!busy) make();
  };

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-neutral-200 bg-white p-3 dark:border-neutral-800 dark:bg-neutral-900" data-testid="alias-maker">
      <p className="text-[12px] leading-relaxed text-neutral-600 dark:text-neutral-400">{t('alias.lead')}</p>
      <div className="flex flex-col gap-1.5">
        <span id="alias-service" className="text-[13px] font-medium text-neutral-700 dark:text-neutral-300">
          {t('alias.service')}
        </span>
        <div role="group" aria-labelledby="alias-service" className="flex flex-wrap gap-1.5">
          {offered.map((entry) => (
            <button
              key={entry.id}
              type="button"
              aria-pressed={entry.id === chosen}
              onClick={() => choose(entry.id)}
              className={cx(
                'kr-press h-8 rounded-lg px-3 text-[13px]',
                entry.id === chosen ? 'bg-brand-600 text-white' : 'bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400',
              )}
            >
              {entry.name}
            </button>
          ))}
        </div>
        {host.aliasNote && <p className="text-[12px] text-neutral-600 dark:text-neutral-400">{host.aliasNote}</p>}
      </div>
      {needsKey && (
        <div className="flex flex-col gap-1.5">
          <label htmlFor="alias-key" className="text-[13px] font-medium text-neutral-700 dark:text-neutral-300">
            {t('alias.key', { service })}
          </label>
          <PasswordInput id="alias-key" value={key} onChange={(event) => setKey(event.target.value)} onKeyDown={onKeyDown} />
          <p className="text-[12px] text-neutral-600 dark:text-neutral-400">{t('alias.keyHint', { service })}</p>
          <a href={provider.keyPage} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 self-start text-[12px] font-medium text-brand-700 underline dark:text-brand-300">
            {t('apikey.replaceAt', { service })}
            <ExternalIcon className="h-3.5 w-3.5" />
          </a>
        </div>
      )}
      {site && <p className="text-[12px] text-neutral-600 dark:text-neutral-400">{t('alias.site', { service, site })}</p>}
      {error && (
        <div role="alert">
          <Callout tone="danger">{error}</Callout>
        </div>
      )}
      <div className="flex justify-end">
        <Button variant="primary" size="sm" disabled={busy || (needsKey && !key.trim())} onClick={make}>
          {t('alias.make')}
        </Button>
      </div>
    </div>
  );
}
