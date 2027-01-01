import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  chooseKeys,
  formatAccountKitKey,
  importFileBytes,
  importKdbx,
  isAccountKitKey,
  isKdbx,
  MAX_BACKUP_BYTES,
  parseBackup,
  PassholdError,
  secretOf,
  type DeviceCredential,
  type ImportResult,
  type VaultData,
  type VaultFile,
  type VaultSecret,
  type WalletDraft,
} from '@passhold/core';
import { describeError } from '../i18n/errors.js';
import type { MessageKey } from '../i18n/locales/en.js';
import { useT } from '../i18n/react.js';
import { send, type RestoreResult, type SecurityKey } from '../lib/messaging.js';
import { browserName, keepsInGoogle } from '../lib/name.js';
import { isFirefox } from '../lib/platform.js';
import { openBrowserPasswords } from '../ui/browserPasswords.js';
import { useAction } from '../ui/hooks.js';
import { BackupIcon, DownloadIcon, ExportIcon, ExternalIcon, ImportIcon, KeyIcon, PassholdMark } from '../ui/icons.js';
import { Button, Callout, cx } from '../ui/primitives.js';
import { QrCode } from '../ui/QrCode.js';
import { PasswordInput } from '../popup/PasswordInput.js';
import { useProof } from '../ui/Proof.js';
import { JobRow, Muted, Section, StateDot, SubpageHeader } from './Section.js';

export type BackupJob = 'backup' | 'restore' | 'import' | 'export' | 'sheet';

/** Hand the person a file, as a download from this page. */
function download(name: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const today = () => new Date().toISOString().slice(0, 10);

function useWhen() {
  const t = useT();
  return new Intl.DateTimeFormat(t.locale, { dateStyle: 'medium', timeStyle: 'short' });
}

/** A form inside a card. */
export function Card({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-3 p-4">{children}</div>;
}

/**
 * Four jobs, under the account in "Account & sync": a backup, bringing one
 * back, and the plain-text ways in and out. Opened from the popup or the
 * checkup, it goes straight to the one asked for.
 */
export function BackupPanel({
  data,
  secret,
  device,
  keys,
  email = null,
  passwordless = false,
  job,
  onJob,
  onNew,
}: {
  data: VaultData;
  secret: VaultSecret;
  device: DeviceCredential | null;
  keys: SecurityKey[];
  email?: string | null;
  passwordless?: boolean;
  job: BackupJob | null;
  onJob: (job: BackupJob | null) => void;
  onNew: (count: number) => void;
}) {
  const t = useT();
  const when = useWhen();
  const back = () => onJob(null);

  if (job === 'backup') {
    return (
      <>
        <SubpageHeader
          title={t('settings.backup')}
          description={secret === 'recoveryKey' ? t('settings.backupBodyRecovery') : t('settings.backupBody')}
          onBack={back}
        />
        <Backup data={data} secret={secret} device={device} keys={keys} />
      </>
    );
  }
  if (job === 'restore') {
    return (
      <>
        <SubpageHeader title={t('settings.restoreBackup')} description={t('settings.restoreBodyMerge')} onBack={back} />
        <Restore merge onNew={onNew} />
      </>
    );
  }
  if (job === 'import') {
    return (
      <>
        <SubpageHeader title={t('settings.import')} description={t('backup.importRow')} onBack={back} />
        <Import data={data} />
      </>
    );
  }
  if (job === 'export') {
    return (
      <>
        <SubpageHeader title={t('settings.export')} description={t('settings.exportBody')} onBack={back} />
        <Export secret={secret} device={device} keys={keys} apiKeys={data.wallet.some((item) => item.kind === 'apikey' && item.deletedAt === null)} />
      </>
    );
  }
  if (job === 'sheet') {
    const account = email !== null;
    return (
      <>
        <SubpageHeader
          title={t(account ? 'accountKit.sheetTitle' : 'kit.title')}
          description={t(account ? (passwordless ? 'accountKit.keepNoPassword' : 'accountKit.keep') : 'kit.keep')}
          onBack={back}
        />
        <RecoverySheet email={email} passwordless={passwordless} />
      </>
    );
  }

  const account = email !== null;
  return (
    <>
      <Section title={t('nav.backup')} description={t('backup.description')}>
        <JobRow
          Icon={DownloadIcon}
          title={t('settings.backup')}
          body={t('backup.backupRow')}
          onClick={() => onJob('backup')}
          status={
            <>
              <StateDot good={data.lastBackupAt !== null} />
              {data.lastBackupAt ? t('settings.backupLast', { date: when.format(data.lastBackupAt) }) : t('settings.backupNever')}
            </>
          }
        />
        <JobRow Icon={BackupIcon} title={t('settings.restoreBackup')} body={t('backup.restoreRow')} onClick={() => onJob('restore')} />
        <JobRow Icon={ImportIcon} title={t('settings.import')} body={t('backup.importRow')} onClick={() => onJob('import')} />
        <JobRow Icon={ExportIcon} title={t('settings.export')} body={t('backup.exportRow')} tone="warning" onClick={() => onJob('export')} />
        <JobRow
          Icon={KeyIcon}
          title={t(account ? 'accountKit.sheetTitle' : 'kit.title')}
          body={t(account ? (passwordless ? 'accountKit.keepNoPassword' : 'accountKit.keep') : 'kit.keep')}
          onClick={() => onJob('sheet')}
        />
      </Section>
    </>
  );
}

function Backup({ data, secret, device, keys }: { data: VaultData; secret: VaultSecret; device: DeviceCredential | null; keys: SecurityKey[] }) {
  const t = useT();
  const when = useWhen();
  const proof = useProof({ secret, device, keys });
  const [done, setDone] = useState(false);
  const { busy, error, run } = useAction();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!proof.ready || busy) return;
    setDone(false);
    void run(async () => {
      const { backup } = await send({ type: 'vault/backup', proof: await proof.get() });
      download(`passhold-backup-${today()}.json`, backup, 'application/json');
      proof.reset();
      setDone(true);
    });
  };

  return (
    <Section id="backup">
      <Card>
        <p className="flex items-center text-[13px] font-medium" data-testid="last-backup">
          <StateDot good={data.lastBackupAt !== null} />
          {data.lastBackupAt ? t('settings.backupLast', { date: when.format(data.lastBackupAt) }) : t('settings.backupNever')}
        </p>
        <form onSubmit={submit} className="flex flex-col gap-3">
          {proof.field}
          <div>
            <Button type="submit" variant="primary" disabled={!proof.ready || busy}>
              {t('settings.backupButton')}
            </Button>
          </div>
        </form>
        {done && <Callout tone="info">{t('settings.backupDone')}</Callout>}
        {error && <Callout tone="danger">{error}</Callout>}
      </Card>
    </Section>
  );
}

/**
 * Restoring. With no vault here the backup becomes the vault; with one
 * (`merge`), the backup's logins are added to it and nothing is removed.
 */
export function Restore({ merge, onNew }: { merge: boolean; onNew: (count: number) => void }) {
  const t = useT();
  const made = useWhen();
  const input = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState<{ text: string; file: VaultFile } | null>(null);
  const [password, setPassword] = useState('');
  const [result, setResult] = useState<RestoreResult | null>(null);
  const { busy, error, setError, run } = useAction();

  const choose = async (file: File | undefined) => {
    setChosen(null);
    setResult(null);
    setError(null);
    if (!file) return;
    try {
      // Read only to say at once whether it is a backup: the service worker
      // checks it again, and is the one that opens it.
      if (file.size > MAX_BACKUP_BYTES) throw new PassholdError('backupInvalid');
      const text = await file.text();
      setChosen({ text, file: parseBackup(text) });
    } catch (caught) {
      const { key, values } = describeError(caught);
      setError(t(key, values));
    } finally {
      if (input.current) input.current.value = '';
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!chosen || !password) return;
    void run(async () => {
      const outcome = await send({ type: 'vault/restore', backup: chosen.text, password });
      setChosen(null);
      setPassword('');
      if (outcome.mode === 'new') onNew(outcome.added);
      else setResult(outcome);
    });
  };

  return (
    <Section id="restore">
      <Card>
        {!merge && <Muted>{t('settings.restoreBodyNew')}</Muted>}
        <input
          ref={input}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={(event) => void choose(event.target.files?.[0])}
          data-testid="restore-file"
        />
        <div>
          <Button onClick={() => input.current?.click()}>{t('settings.restoreChoose')}</Button>
        </div>
        {chosen && (
          <form onSubmit={submit} className="flex flex-col gap-3 rounded-xl bg-neutral-100 p-3 dark:bg-neutral-800">
            <p className="text-[13px]">{t('settings.restoreMade', { date: made.format(chosen.file.updatedAt) })}</p>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
              <label className="flex flex-1 flex-col gap-1.5 text-[13px] font-medium">
                {secretOf(chosen.file) === 'recoveryKey' ? t('settings.restoreRecoveryKey') : t('settings.restorePassword')}
                <PasswordInput value={password} onChange={(event) => setPassword(event.target.value)} />
              </label>
              <Button type="submit" variant="primary" disabled={!password || busy}>
                {t('settings.restoreButton')}
              </Button>
            </div>
          </form>
        )}
        {result && (
          <Callout tone="info">
            {result.added || result.updated
              ? [result.added ? t('settings.restoreAdded', { count: result.added }) : '', result.updated ? t('settings.restoreUpdated', { count: result.updated }) : '']
                  .filter(Boolean)
                  .join(' ')
              : t('settings.restoreNothing')}
          </Callout>
        )}
        {error && <Callout tone="danger">{error}</Callout>}
      </Card>
    </Section>
  );
}

/** Where to keep the two-step codes Passhold does not: Keyrook's own authenticator. */
const AUTHENTICATOR = 'https://keyrook.com/authenticator/';

/** "3 logins, 2 passkeys, 2 cards and 1 note", in the reader's language. */
function useWhatFound() {
  const t = useT();
  return ({ drafts, passkeys, wallet }: Pick<ImportResult, 'drafts' | 'passkeys' | 'wallet'>) => {
    const of = (kind: WalletDraft['kind']) => wallet.filter((item) => item.kind === kind).length;
    const counts: [number, MessageKey][] = [
      [drafts.length, 'settings.importLogins'],
      // With the new logins, and for logins already here.
      [drafts.filter((draft) => draft.passkey).length + passkeys.length, 'settings.importPasskeys'],
      [of('card'), 'settings.importCards'],
      [of('address'), 'settings.importAddresses'],
      [of('note'), 'settings.importNotes'],
      [of('apikey'), 'settings.importApiKeys'],
    ];
    const said = counts.filter(([count]) => count > 0).map(([count, key]) => t(key, { count }));
    return new Intl.ListFormat(t.locale, { type: 'conjunction' }).format(said);
  };
}

function Import({ data }: { data: VaultData }) {
  const t = useT();
  const whatFound = useWhatFound();
  const input = useRef<HTMLInputElement>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [imported, setImported] = useState<Pick<ImportResult, 'drafts' | 'passkeys' | 'wallet' | 'twoFactor' | 'passkeysLeft'> | null>(null);
  // KeePass (.kdbx) binary databases require the database master password before reading entries.
  const [pendingKdbx, setPendingKdbx] = useState<{ name: string; bytes: Uint8Array } | null>(null);
  const [kdbxPassword, setKdbxPassword] = useState('');
  // Which of the entries that look like API keys come as keys: all, until their owner unticks one.
  const [asKeys, setAsKeys] = useState<ReadonlySet<number>>(new Set());
  const { busy, error, setError, run } = useAction();

  const choose = async (file: File | undefined) => {
    setResult(null);
    setImported(null);
    setPendingKdbx(null);
    setKdbxPassword('');
    setError(null);
    if (!file) return;
    try {
      // As bytes: a .kdbx asks for its password, a .1pux is a ZIP archive, and any other file is read as text.
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (isKdbx(bytes)) {
        setPendingKdbx({ name: file.name, bytes });
        return;
      }
      const read = await importFileBytes(bytes, data);
      setAsKeys(new Set(read.keys.map((_, index) => index)));
      setResult(read);
    } catch (caught) {
      const { key, values } = describeError(caught);
      setError(t(key, values));
    } finally {
      if (input.current) input.current.value = '';
    }
  };

  const unlockKdbx = (event: FormEvent) => {
    event.preventDefault();
    if (!pendingKdbx || !kdbxPassword || busy) return;
    void run(async () => {
      const read = await importKdbx(pendingKdbx.bytes, kdbxPassword, data);
      setPendingKdbx(null);
      setKdbxPassword('');
      setAsKeys(new Set(read.keys.map((_, index) => index)));
      setResult(read);
    });
  };

  const found = result ? result.drafts.length + result.passkeys.length + result.wallet.length : 0;
  const chosen = result ? chooseKeys(result, asKeys) : null;
  // Said before the import and after it: after is when the old manager gets deleted.
  const twoFactor = (result ?? imported)?.twoFactor ?? 0;
  const passkeysLeft = (result ?? imported)?.passkeysLeft ?? 0;
  return (
    <Section id="import">
      <Card>
        <input ref={input} type="file" accept=".csv,.json,.1pux,.kdbx,text/csv,application/json" className="hidden" onChange={(event) => void choose(event.target.files?.[0])} data-testid="import-file" />
        <ImportSteps>
          <Button variant="primary" onClick={() => input.current?.click()}>
            {t('settings.importChoose')}
          </Button>
        </ImportSteps>
        {pendingKdbx && (
          <form onSubmit={unlockKdbx} className="flex flex-col gap-3 rounded-xl bg-neutral-100 p-3 dark:bg-neutral-800" data-testid="import-kdbx-form">
            <p className="truncate font-mono text-[12.5px] text-neutral-700 dark:text-neutral-300">{pendingKdbx.name}</p>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
              <label className="flex flex-1 flex-col gap-1.5 text-[13px] font-medium">
                {t('unlock.password')}
                <PasswordInput value={kdbxPassword} onChange={(event) => setKdbxPassword(event.target.value)} data-testid="import-kdbx-password" />
              </label>
              <div className="flex gap-2">
                <Button type="submit" variant="primary" disabled={!kdbxPassword || busy} data-testid="import-kdbx-unlock">
                  {t('unlock.submit')}
                </Button>
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    setPendingKdbx(null);
                    setKdbxPassword('');
                    setError(null);
                  }}
                >
                  {t('common.cancel')}
                </Button>
              </div>
            </div>
          </form>
        )}
        {result && (
          <div className="flex flex-col gap-2 rounded-xl bg-neutral-100 p-3 text-[13px] dark:bg-neutral-800">
            {found ? <p>{t('settings.importFound', { what: whatFound({ drafts: chosen!.logins, passkeys: chosen!.passkeys, wallet: chosen!.wallet }) })}</p> : <p>{t('settings.importNothing')}</p>}
            {result.keys.length > 0 && (
              <fieldset className="flex flex-col gap-1.5 rounded-lg bg-white p-2.5 dark:bg-neutral-900" data-testid="import-keys">
                <legend className="px-1 font-medium">{t('settings.importKeysTitle')}</legend>
                <p className="text-[12.5px] text-neutral-600 dark:text-neutral-400">{t('settings.importKeysBody')}</p>
                {result.keys.map((candidate, index) => (
                  <label key={index} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={asKeys.has(index)}
                      onChange={(event) =>
                        setAsKeys((now) => {
                          const next = new Set(now);
                          if (event.target.checked) next.add(index);
                          else next.delete(index);
                          return next;
                        })
                      }
                      className="h-4 w-4 accent-brand-600"
                    />
                    <span className="truncate">{candidate.draft.title || candidate.draft.keyId}</span>
                  </label>
                ))}
              </fieldset>
            )}
            {result.skipped > 0 && <p>{t('settings.importSkipped', { count: result.skipped })}</p>}
            {result.duplicates > 0 && <p>{t('settings.importDuplicates', { count: result.duplicates })}</p>}
            {found > 0 && (
              <div>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const { logins, passkeys, wallet } = chooseKeys(result, asKeys);
                      await send({ type: 'vault/mutate', mutation: { op: 'import', logins, passkeys, wallet } });
                      setImported({ drafts: logins, passkeys, wallet, twoFactor: result.twoFactor, passkeysLeft: result.passkeysLeft });
                      setResult(null);
                    })
                  }
                >
                  {t('settings.importConfirm')}
                </Button>
              </div>
            )}
          </div>
        )}
        {imported && (
          <Callout tone="info">
            {t('settings.importDone', { what: whatFound(imported) })} {t('settings.importDelete')}
          </Callout>
        )}
        {passkeysLeft > 0 && (
          <Callout tone="warning">
            <p>{t('settings.importPasskeysLeft', { count: passkeysLeft })}</p>
          </Callout>
        )}
        {twoFactor > 0 && (
          <Callout tone="warning">
            <p>{t('settings.importTwoFactor', { count: twoFactor })}</p>
            <a href={AUTHENTICATOR} target="_blank" rel="noopener noreferrer" className="mt-1 inline-flex items-center gap-1 font-medium underline underline-offset-2">
              {t('settings.importAuthenticator')}
              <ExternalIcon className="h-3.5 w-3.5" />
            </a>
          </Callout>
        )}
        {error && <Callout tone="danger">{error}</Callout>}
      </Card>
      <div className="flex flex-col gap-2 border-t border-neutral-100 p-4 text-[12.5px] leading-relaxed text-neutral-600 dark:border-neutral-800/80 dark:text-neutral-400">
        <p className="max-w-[72ch]">{t('settings.importBody')}</p>
        <p className="max-w-[72ch]">{t('settings.importOnePux')}</p>
      </div>
    </Section>
  );
}

/**
 * The way from the browser Passhold runs in, which is where most people's
 * passwords are: open what it keeps, export it there, choose the file. Only
 * the browser can write that file. Firefox lets no extension open its page of
 * logins, so there its address is given to type.
 */
function ImportSteps({ children }: { children: ReactNode }) {
  const t = useT();
  const browser = browserName();
  const steps = [
    isFirefox() ? (
      <p>{t('settings.importOpenAt', { browser, address: 'about:logins' })}</p>
    ) : (
      <>
        <p>{t('settings.importOpen', { browser })}</p>
        <Button size="sm" onClick={openBrowserPasswords}>
          {t('general.browserSavingOpen')} <ExternalIcon className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
        {keepsInGoogle() && <p className="text-[12.5px] text-neutral-600 dark:text-neutral-400">{t('settings.importPhone', { browser })}</p>}
      </>
    ),
    <p>{t('settings.importExport')}</p>,
    children,
  ];
  return (
    <ol className="flex flex-col gap-4" data-testid="import-steps">
      {steps.map((step, index) => (
        <li key={index} className={cx('flex gap-3', step === children && 'items-center')}>
          <span
            aria-hidden="true"
            className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-brand-50 text-[12.5px] font-semibold text-brand-700 dark:bg-brand-500/10 dark:text-brand-300"
          >
            {new Intl.NumberFormat(t.locale).format(index + 1)}
          </span>
          <div className="flex min-w-0 flex-1 flex-col items-start gap-2 pt-0.5 text-[13.5px] leading-relaxed">{step}</div>
        </li>
      ))}
    </ol>
  );
}

/** `apiKeys`: the vault holds some, which go out as a CSV file of their own: the logins' columns, which every browser reads, have no place for them. */
function Export({ secret, device, keys, apiKeys }: { secret: VaultSecret; device: DeviceCredential | null; keys: SecurityKey[]; apiKeys: boolean }) {
  const t = useT();
  const proof = useProof({ secret, device, keys });
  const [done, setDone] = useState(false);
  const { busy, error, run } = useAction();

  const exportAs = (kind?: 'apikey') => {
    if (!proof.ready || busy) return;
    void run(async () => {
      const { csv } = await send({ type: 'vault/exportCsv', proof: await proof.get(), ...(kind ? { kind } : {}) });
      download(kind ? `passhold-api-keys-${today()}.csv` : `passhold-${today()}.csv`, csv, 'text/csv');
      proof.reset();
      setDone(true);
    });
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    exportAs();
  };

  return (
    <Section id="export">
      <Card>
        <form onSubmit={submit} className="flex flex-col gap-3">
          {proof.field}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={!proof.ready || busy}>
              {t('settings.exportButton')}
            </Button>
            {apiKeys && (
              <Button disabled={!proof.ready || busy} onClick={() => exportAs('apikey')}>
                {t('settings.exportApiKeys')}
              </Button>
            )}
          </div>
        </form>
        {done && <Callout tone="info">{t('settings.exportDone')}</Callout>}
        {error && <Callout tone="danger">{error}</Callout>}
      </Card>
    </Section>
  );
}

const SHEET_BOXES = Array.from({ length: 8 }, (_, index) => index);

/**
 * Printable archival recovery kit accessible anytime from Backup & import.
 * Prints either a blank fill-in-by-hand sheet or a typed recovery key with a scannable QR code.
 */
function RecoverySheet({ email, passwordless }: { email: string | null; passwordless: boolean }) {
  const t = useT();
  const [typed, setTyped] = useState('');
  const account = email !== null;
  const made = new Intl.DateTimeFormat(t.locale, { dateStyle: 'long' }).format(new Date());
  const trimmed = typed.trim();
  const displayKey = trimmed ? (isAccountKitKey(trimmed) ? formatAccountKitKey(trimmed) : trimmed) : null;

  return (
    <div className="flex flex-col gap-6">
      <div className="print:hidden">
        <Section id="sheet">
          <Card>
            <label className="flex flex-col gap-1.5 text-[13px] font-medium">
              {t(account ? 'account.recoveryKey' : 'kit.keyLabel')}
              <input
                type="text"
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                className="h-10 rounded-xl border border-neutral-200 bg-white px-3 font-mono text-[13px] focus:border-brand-500 dark:border-neutral-800 dark:bg-neutral-900"
                data-testid="recovery-sheet-key-input"
              />
            </label>
            <div>
              <Button variant="primary" onClick={() => window.print()} data-testid="recovery-sheet-print">
                {t('recovery.print')}
              </Button>
            </div>
          </Card>
        </Section>
      </div>

      <article
        className="rounded-2xl border border-neutral-300 bg-white p-8 text-black print:rounded-none print:border-0 print:p-10"
        data-testid="recovery-sheet-printable"
      >
        <div className="flex items-center gap-3">
          <PassholdMark size={36} />
          <div>
            <p className="text-[16px] font-semibold">{t(account ? 'accountKit.sheetTitle' : 'kit.title')}</p>
            <p className="text-[12px]">{t('kit.made', { date: made })}</p>
          </div>
        </div>
        {email && (
          <div className="mt-6 rounded-xl border border-black/25 p-4">
            <p className="text-[11px] font-semibold uppercase tracking-wide">{t('account.email')}</p>
            <p className="mt-1 break-all font-mono text-[14px]">{email}</p>
          </div>
        )}
        <div className="mt-6 rounded-xl border border-black p-6">
          <p className="text-[12px] font-semibold uppercase tracking-wide">{t('kit.keyLabel')}</p>
          {displayKey ? (
            <div className="mt-3 flex items-center gap-8">
              <p className="flex-1 break-all font-mono text-[20px] tracking-wider">{displayKey}</p>
              <QrCode text={displayKey} size={128} label={t('recovery.qrLabel')} exact />
            </div>
          ) : (
            <div className="mt-4 grid grid-cols-4 gap-3">
              {SHEET_BOXES.map((box) => (
                <div key={box} className="h-11 rounded-lg border border-black/50" />
              ))}
            </div>
          )}
        </div>
        <h2 className="mt-8 text-[14px] font-semibold">
          {t(passwordless ? 'accountKit.whenTitleNoPassword' : account ? 'accountKit.whenTitle' : 'kit.whenTitle')}
        </h2>
        <ul className="mt-2 list-disc space-y-1.5 ps-5 text-[13px] leading-relaxed">
          <li>{t(passwordless ? 'accountKit.inPassholdNoPassword' : account ? 'accountKit.inPasshold' : 'kit.sameDevice')}</li>
          <li>{t(account ? 'accountKit.inAuthenticator' : 'kit.newDevice')}</li>
        </ul>
        <p className="mt-6 text-[13px] leading-relaxed">{t(passwordless ? 'accountKit.keepNoPassword' : account ? 'accountKit.keep' : 'kit.keep')}</p>
      </article>
    </div>
  );
}
