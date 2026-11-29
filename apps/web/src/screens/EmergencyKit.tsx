import { useState } from 'react';
import { formatAccountKitKey, isAccountKitKey } from '@passhold/core';
import type { AccountView } from '../../../extension/src/lib/messaging.js';
import { BackIcon, CheckIcon, PassholdMark } from '../../../extension/src/ui/icons.js';
import { Button, Callout, Spinner } from '../../../extension/src/ui/primitives.js';
import { QrCode } from '../../../extension/src/ui/QrCode.js';
import { ask } from '../client.js';
import { useSay } from '../ui.js';
import { fill, WORDS } from '../words.js';

const BLANK_GROUPS = Array.from({ length: 8 }, (_, index) => index);

/**
 * Printable archival Emergency Kit for the signed-in Keyrook account.
 * Works completely offline in memory: either as a blank fill-in-by-hand sheet,
 * or with a typed 32-character Keyrook recovery key + scannable QR code.
 */
export function EmergencyKitScreen({ account, onBack }: { account: AccountView; onBack: () => void }) {
  const say = useSay();
  const [typed, setTyped] = useState('');
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trimmed = typed.trim();
  const formatted = trimmed && isAccountKitKey(trimmed) ? formatAccountKitKey(trimmed) : null;
  const made = new Intl.DateTimeFormat('en', { dateStyle: 'long' }).format(new Date());

  const verify = () => {
    if (!formatted || busy) return;
    setBusy(true);
    setError(null);
    setVerified(false);
    void ask({ type: 'account/checkKit', recoveryKey: formatted })
      .then(() => setVerified(true))
      .catch((caught: unknown) => setError(say(caught)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="flex h-full min-h-0 flex-col print:block print:h-auto" data-testid="emergency-kit">
      <header className="flex items-center gap-1 border-b border-neutral-200 px-2 py-2 dark:border-neutral-800 print:hidden">
        <Button variant="ghost" aria-label={WORDS.back} title={WORDS.back} onClick={onBack}>
          <BackIcon className="h-5 w-5" />
        </Button>
        <h1 className="text-[16px] font-semibold">{WORDS.emergencyKit}</h1>
      </header>

      <div className="scrollarea min-h-0 flex-1 overflow-y-auto px-4 py-4 print:overflow-visible print:p-0">
        <div className="mx-auto flex max-w-2xl flex-col gap-5 print:max-w-none">
          <div className="flex flex-col gap-3 rounded-2xl border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900 print:hidden">
            <p className="text-[13.5px] leading-relaxed text-neutral-600 dark:text-neutral-400">{WORDS.emergencyKitDesc}</p>
            <label className="flex flex-col gap-1.5 text-[13px] font-medium">
              {WORDS.emergencyKitKeyOptional}
              <input
                type="text"
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                value={typed}
                onChange={(event) => {
                  setTyped(event.target.value);
                  setVerified(false);
                  setError(null);
                }}
                className="h-11 w-full rounded-xl border border-neutral-200 bg-neutral-50 px-3 font-mono text-[13px] focus:border-brand-500 dark:border-neutral-800 dark:bg-neutral-950"
                data-testid="emergency-kit-key-input"
              />
            </label>
            <p className="text-[12px] leading-relaxed text-neutral-600 dark:text-neutral-400">{WORDS.emergencyKitKeyHint}</p>
            {error && <Callout tone="danger">{error}</Callout>}
            {verified && (
              <Callout tone="info">
                <span className="inline-flex items-center gap-1.5">
                  <CheckIcon className="h-4 w-4 shrink-0" />
                  {WORDS.emergencyKitVerified}
                </span>
              </Callout>
            )}
            <div className="flex flex-wrap gap-2 pt-1">
              <Button variant="primary" onClick={() => window.print()} data-testid="emergency-kit-print">
                {WORDS.emergencyKitPrint}
              </Button>
              {formatted && (
                <Button variant="secondary" disabled={busy} onClick={verify} data-testid="emergency-kit-verify">
                  {busy ? <Spinner /> : WORDS.emergencyKitVerify}
                </Button>
              )}
            </div>
          </div>

          {/* Archival sheet: shown as preview on screen and printed black-on-white on paper. */}
          <article
            className="rounded-2xl border border-neutral-300 bg-white p-6 text-black shadow-sm print:rounded-none print:border-0 print:p-8 print:shadow-none"
            data-testid="emergency-kit-sheet"
          >
            <div className="flex items-center justify-between gap-4 border-b border-black/15 pb-4">
              <div className="flex items-center gap-3">
                <PassholdMark size={36} />
                <div>
                  <h2 className="text-[17px] font-semibold tracking-[-0.01em]">Passhold · {WORDS.emergencyKit}</h2>
                  <p className="text-[12px] text-neutral-700">{fill(WORDS.emergencyKitPrinted, { date: made })}</p>
                </div>
              </div>
              <span className="rounded-md border border-black/25 px-2 py-0.5 font-mono text-[11px] uppercase tracking-wider">Keyrook</span>
            </div>

            <dl className="mt-5 grid gap-3 sm:grid-cols-2">
              <div className="rounded-xl border border-black/20 p-3">
                <dt className="text-[11px] font-semibold uppercase tracking-wide text-neutral-700">{WORDS.emergencyKitEmail}</dt>
                <dd className="mt-1 break-all font-mono text-[13.5px] font-medium">{account.email}</dd>
              </div>
              <div className="rounded-xl border border-black/20 p-3">
                <dt className="text-[11px] font-semibold uppercase tracking-wide text-neutral-700">{WORDS.emergencyKitWhere}</dt>
                <dd className="mt-1 font-mono text-[13.5px]">vault.keyrook.com · account.keyrook.com</dd>
              </div>
            </dl>

            <div className="mt-5 rounded-xl border border-black p-5">
              <p className="text-[11px] font-semibold uppercase tracking-wide">{WORDS.recovery}</p>
              {formatted ? (
                <div className="mt-3 flex flex-col items-start justify-between gap-5 sm:flex-row sm:items-center">
                  <p className="break-all font-mono text-[18px] font-medium tracking-wider" data-testid="emergency-kit-formatted-key">
                    {formatted}
                  </p>
                  <div className="shrink-0">
                    <QrCode text={formatted} size={120} label={WORDS.recovery} exact />
                  </div>
                </div>
              ) : (
                <div className="mt-2.5">
                  <p className="text-[12px] text-neutral-700">{WORDS.emergencyKitBlankNote}</p>
                  <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                    {BLANK_GROUPS.map((group) => (
                      <div key={group} className="flex h-11 items-end rounded-lg border border-black/40 px-2 pb-1.5 font-mono text-[10px] text-neutral-500">
                        {String(group + 1).padStart(2, '0')}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="mt-6">
              <h3 className="text-[13.5px] font-semibold">{WORDS.emergencyKitStepsTitle}</h3>
              <ol className="mt-2 list-decimal space-y-1.5 ps-5 text-[12.5px] leading-relaxed text-neutral-800">
                <li>{WORDS.emergencyKitStep1}</li>
                <li>{WORDS.emergencyKitStep2}</li>
                <li>{WORDS.emergencyKitStep3}</li>
              </ol>
            </div>
          </article>
        </div>
      </div>
    </div>
  );
}
