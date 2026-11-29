import { useEffect, useMemo, useState } from 'react';
import { hostAllowed, normalizeRequestUrl } from '@passhold/core';
import { useT } from '../i18n/react.js';
import {
  send,
  type AgentBrowserItemView,
  type AgentBrowserStatusView,
  type AgentBrowserTotpResult,
  type PageInfo,
} from '../lib/messaging.js';
import { useAction } from '../ui/hooks.js';
import { BackIcon, KeyIcon, RefreshIcon, ShieldCheckIcon } from '../ui/icons.js';
import { Button, Callout, cx, Spinner } from '../ui/primitives.js';
import { Brand } from './Header.js';

function matchesActiveSite(hosts: readonly string[], pageUrl: string | null): boolean {
  if (!pageUrl || hosts.length === 0) return false;
  try {
    const normalized = normalizeRequestUrl(pageUrl, { allowInsecureLoopback: true });
    return hostAllowed(normalized, hosts);
  } catch {
    return false;
  }
}

/**
 * Enrollment screen for setting up an isolated Agent Mode browser profile
 * using a one-time invitation (`phi_...`) or machine token (`pht_...`).
 */
export function AgentModeEnrollScreen({ onBack }: { onBack: () => void }) {
  const t = useT();
  const [input, setInput] = useState('');
  const { busy, error, run } = useAction();

  return (
    <div className="flex min-h-[560px] flex-col gap-4 p-5" data-testid="agent-mode-enroll">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onBack}
          aria-label={t('common.back')}
          className="-ms-1.5 grid h-8 w-8 place-items-center rounded-lg text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-900 dark:hover:text-neutral-100"
        >
          <BackIcon className="h-4 w-4 kr-icon-flip" />
        </button>
        <Brand />
        <span className="w-8" />
      </div>

      <div className="flex flex-col gap-2 pt-2">
        <h1 className="text-[20px] font-semibold leading-tight tracking-[-0.01em]">{t('agentMode.setupTitle')}</h1>
        <p className="text-[13px] leading-relaxed text-neutral-600 dark:text-neutral-400">{t('agentMode.setupBody')}</p>
      </div>

      <Callout tone="info">{t('agentMode.isolatedNote')}</Callout>

      <label className="flex flex-col gap-1.5">
        <span className="text-[12.5px] font-medium text-neutral-700 dark:text-neutral-300">{t('agentMode.inputLabel')}</span>
        <textarea
          rows={4}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="phi_... / pht_..."
          spellCheck={false}
          autoComplete="off"
          data-testid="agent-mode-input"
          className="w-full resize-none rounded-xl border border-neutral-200 bg-white px-3 py-2.5 font-mono text-[12px] text-neutral-900 placeholder:text-neutral-400 focus:border-brand-500 focus:outline-none dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
        />
      </label>

      {error && <Callout tone="danger">{error}</Callout>}

      <div className="mt-auto flex flex-col gap-2">
        <Button
          variant="primary"
          className="w-full"
          disabled={busy || !input.trim()}
          data-testid="agent-mode-connect"
          onClick={() => void run(() => send({ type: 'agentBrowser/enroll', input }))}
        >
          {busy ? <Spinner className="h-4 w-4" /> : t('agentMode.connect')}
        </Button>
      </div>
    </div>
  );
}

/**
 * Locked-down popup / options view for an enrolled Agent Mode browser.
 * Never renders passwords, TOTP setup seeds, or personal vault controls.
 */
export function AgentModeScreen({ machine: initial, compact = false }: { machine: AgentBrowserStatusView; compact?: boolean }) {
  const t = useT();
  const [machine, setMachine] = useState<AgentBrowserStatusView>(initial);
  const [page, setPage] = useState<PageInfo | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [totpShown, setTotpShown] = useState<{ itemKey: string; result: AgentBrowserTotpResult } | null>(null);
  const [tick, setTick] = useState(0);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [activeOpKey, setActiveOpKey] = useState<string | null>(null);
  const { busy, error, run } = useAction();

  useEffect(() => {
    setMachine(initial);
  }, [initial]);

  const refreshAll = async () => {
    const [nextMachine, nextPage] = await Promise.all([
      send({ type: 'agentBrowser/sync' }),
      send({ type: 'page/info' }).catch(() => null),
    ]);
    setMachine(nextMachine);
    if (nextPage) setPage(nextPage);
  };

  useEffect(() => {
    let alive = true;
    void Promise.all([
      send({ type: 'agentBrowser/sync' }).catch(() => null),
      send({ type: 'page/info' }).catch(() => null),
    ]).then(([nextMachine, nextPage]) => {
      if (!alive) return;
      if (nextMachine) setMachine(nextMachine);
      if (nextPage) setPage(nextPage);
    });
    return () => {
      alive = false;
    };
  }, []);

  // Automatically poll confirmation status while waiting for owner approval on main Passhold.
  useEffect(() => {
    if (machine.confirmed || machine.revoked) return;
    let alive = true;
    const id = setInterval(() => {
      void send({ type: 'agentBrowser/sync' }).then(
        (next) => {
          if (alive) setMachine(next);
        },
        () => undefined,
      );
    }, 3_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [machine.confirmed, machine.revoked]);

  // Countdown timer for ephemeral 6-digit 2FA codes (auto-clears on expiry).
  useEffect(() => {
    if (!totpShown) return;
    const id = setInterval(() => {
      if (Date.now() >= totpShown.result.expiresAt) {
        setTotpShown(null);
      } else {
        setTick((n) => n + 1);
      }
    }, 1_000);
    return () => clearInterval(id);
  }, [totpShown]);

  const { matching, others } = useMemo(() => {
    const matchList: AgentBrowserItemView[] = [];
    const otherList: AgentBrowserItemView[] = [];
    for (const item of machine.items) {
      if (item.canFill && matchesActiveSite(item.hosts, page?.url ?? null)) {
        matchList.push(item);
      } else {
        otherList.push(item);
      }
    }
    return { matching: matchList, others: otherList };
  }, [machine.items, page?.url]);

  const approvalLabel = (approval: AgentBrowserItemView['approval']) => {
    if (approval === 'standing') return t('agents.approvalStanding');
    if (approval === 'session') return t('agents.approvalSession');
    return t('agents.approvalEach');
  };

  const handleFill = (item: AgentBrowserItemView) => {
    const key = `${item.vault}:${item.item}`;
    setNotice(null);
    setActiveOpKey(key);
    void run(async () => {
      try {
        const res = await send({ type: 'agentBrowser/fill', vault: item.vault, item: item.item });
        setNotice(t('agentMode.filled', { title: res.title }));
      } finally {
        setActiveOpKey(null);
      }
    });
  };

  const handleTotp = (item: AgentBrowserItemView) => {
    const key = `${item.vault}:${item.item}`;
    setNotice(null);
    setActiveOpKey(key);
    void run(async () => {
      try {
        const res = await send({ type: 'agentBrowser/totp', vault: item.vault, item: item.item });
        setTotpShown({ itemKey: key, result: res });
        try {
          await navigator.clipboard.writeText(res.code);
          void send({ type: 'clipboard/copied' }).catch(() => undefined);
        } catch {
          // Clipboard may not be available in some contexts; code is shown briefly below.
        }
      } finally {
        setActiveOpKey(null);
      }
    });
  };

  const renderItem = (item: AgentBrowserItemView, canFillHere: boolean) => {
    const key = `${item.vault}:${item.item}`;
    const isWorking = busy && activeOpKey === key;
    const shownCode = totpShown && totpShown.itemKey === key ? totpShown.result : null;
    const secondsLeft = shownCode ? Math.max(1, Math.ceil((shownCode.expiresAt - Date.now()) / 1000)) : 0;
    void tick;

    return (
      <div
        key={key}
        data-testid={`agent-mode-item-${item.item}`}
        className="flex flex-col gap-2 rounded-xl border border-neutral-200/80 bg-white p-3 dark:border-neutral-800 dark:bg-neutral-900"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13.5px] font-medium text-neutral-900 dark:text-neutral-100">{item.title}</div>
            {item.username && (
              <div className="truncate text-[12px] text-neutral-600 dark:text-neutral-400">{item.username}</div>
            )}
            {item.hosts.length > 0 && (
              <div className="truncate font-mono text-[11px] text-neutral-500 dark:text-neutral-400">{item.hosts.join(', ')}</div>
            )}
          </div>
          <span className="shrink-0 rounded-full bg-neutral-100 px-2 py-0.5 text-[11px] font-medium text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">
            {approvalLabel(item.approval)}
          </span>
        </div>

        {shownCode && (
          <div
            data-testid={`agent-mode-totp-code-${item.item}`}
            className="flex items-center justify-between rounded-lg bg-brand-50 px-2.5 py-1.5 text-[12px] text-brand-700 dark:bg-brand-950/40 dark:text-brand-200"
          >
            <span className="font-mono text-[14px] font-semibold tracking-widest">{shownCode.code}</span>
            <span>{t('agentMode.codeCopied', { seconds: secondsLeft })}</span>
          </div>
        )}

        {canFillHere && (
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              data-testid={`agent-mode-fill-${item.item}`}
              onClick={() => handleFill(item)}
            >
              {isWorking ? (
                <span className="inline-flex items-center gap-1.5">
                  <Spinner className="h-3.5 w-3.5" />
                  {t('agentMode.filling')}
                </span>
              ) : (
                t('agentMode.fill')
              )}
            </Button>
            {item.hasTotp && (
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                data-testid={`agent-mode-totp-${item.item}`}
                onClick={() => handleTotp(item)}
              >
                <KeyIcon className="h-3.5 w-3.5" />
                {t('agentMode.codeButton')}
              </Button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className={cx('flex flex-col gap-3.5 p-4', compact ? 'min-h-[420px]' : 'min-h-[560px]')}
      data-testid="agent-mode-screen"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Brand />
          <span className="inline-flex items-center gap-1 rounded-full bg-brand-50 px-2 py-0.5 text-[11px] font-semibold text-brand-700 dark:bg-brand-950/60 dark:text-brand-200">
            <ShieldCheckIcon className="h-3.5 w-3.5" />
            {t('agentMode.badge')}
          </span>
        </div>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          data-testid="agent-mode-refresh"
          onClick={() => void run(refreshAll)}
        >
          <RefreshIcon className="h-3.5 w-3.5" />
          {t('agents.refresh')}
        </Button>
      </div>

      <p className="rounded-xl bg-neutral-100/80 px-3 py-2 text-[12px] leading-relaxed text-neutral-600 dark:bg-neutral-900 dark:text-neutral-400">
        {t('agentMode.isolatedNote')}
      </p>

      {error && <Callout tone="danger">{error}</Callout>}
      {notice && <Callout tone="info">{notice}</Callout>}

      {!machine.confirmed ? (
        <div className="flex flex-col gap-3 rounded-xl border border-neutral-200 bg-neutral-50 p-4 dark:border-neutral-800 dark:bg-neutral-900" data-testid="agent-mode-pending">
          <h2 className="text-[14px] font-semibold text-neutral-900 dark:text-neutral-100">{t('agentMode.pendingTitle')}</h2>
          <p className="text-[12.5px] leading-relaxed text-neutral-600 dark:text-neutral-400">{t('agentMode.pendingBody')}</p>
          {machine.code && (
            <div
              data-testid="agent-mode-confirm-code"
              className="rounded-lg bg-white px-3 py-2.5 text-center font-mono text-[16px] font-semibold tracking-wider text-neutral-900 ring-1 ring-neutral-200 dark:bg-neutral-950 dark:text-neutral-100 dark:ring-neutral-800"
            >
              {machine.code}
            </div>
          )}
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            data-testid="agent-mode-check-confirm"
            onClick={() => void run(refreshAll)}
          >
            {t('agentMode.checkStatus')}
          </Button>
        </div>
      ) : machine.paused || machine.revoked ? (
        <Callout tone="warning">{t('agentMode.pausedNotice')}</Callout>
      ) : machine.items.length === 0 ? (
        <div className="rounded-xl border border-dashed border-neutral-200 p-4 text-center text-[12.5px] leading-relaxed text-neutral-600 dark:border-neutral-800 dark:text-neutral-400">
          {t('agentMode.empty')}
        </div>
      ) : (
        <div className="flex flex-1 flex-col gap-3 overflow-y-auto">
          {matching.length > 0 && (
            <div className="flex flex-col gap-2">
              <div className="px-1 text-[11.5px] font-semibold uppercase tracking-wide text-neutral-500">
                {t('agentMode.thisSite')}
              </div>
              {matching.map((item) => renderItem(item, true))}
            </div>
          )}
          {others.length > 0 && (
            <div className="flex flex-col gap-2">
              <div className="px-1 text-[11.5px] font-semibold uppercase tracking-wide text-neutral-500">
                {t('agentMode.otherGranted')}
              </div>
              {others.map((item) => renderItem(item, false))}
            </div>
          )}
        </div>
      )}

      <div className="mt-auto border-t border-neutral-200/80 pt-3 dark:border-neutral-800">
        {confirmDisconnect ? (
          <div className="flex flex-col gap-2">
            <p className="text-[12px] text-neutral-600 dark:text-neutral-400">{t('agentMode.disconnectConfirm')}</p>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="danger"
                disabled={busy}
                data-testid="agent-mode-disconnect-confirm"
                onClick={() => void run(() => send({ type: 'agentBrowser/disconnect' }))}
              >
                {t('agentMode.disconnect')}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmDisconnect(false)}>
                {t('common.back')}
              </Button>
            </div>
          </div>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            data-testid="agent-mode-disconnect"
            onClick={() => setConfirmDisconnect(true)}
          >
            {t('agentMode.disconnect')}
          </Button>
        )}
      </div>
    </div>
  );
}
