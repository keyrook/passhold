/**
 * Passhold for desktop's window. Before the first render: the relay to the
 * app (so the worker reaches the account's server, its file and Windows
 * Hello), the shared screens told what this window offers and how it speaks,
 * the language and the theme — so nothing paints one way and then another —
 * and the worker started, empty, until the App asks it whose vault is kept.
 */
import './relay.js';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../../extension/src/i18n/react.js';
import { startI18n } from '../../extension/src/i18n/runtime.js';
import { useTransport } from '../../extension/src/lib/messaging.js';
import { setHost } from '../../extension/src/ui/host.js';
import { restart, webTransport } from '../../web/src/client.js';
import { offerAccountPasskeys } from '../../web/src/passkey.js';
import { offerLockChoices } from '../../web/src/session.js';
import { App } from './App.js';
import { LOCK_CHOICES } from './lock.js';
import { speakAsTheApp } from './words.js';
import './desktop.css';

/** The system's light or dark, followed as it changes: the window keeps no choice of its own. */
function startTheme(): void {
  const media = matchMedia('(prefers-color-scheme: dark)');
  const apply = () => (document.documentElement.dataset.theme = media.matches ? 'dark' : 'light');
  apply();
  media.addEventListener('change', apply);
}

useTransport(webTransport);
// A Send waits, as in the web vault, and nothing here opens the extension's settings. No email
// alias either, for now: the window reaches the account's server alone, and the app reaching the
// alias services for it is a change of its own.
setHost({ send: false, openSettings: () => undefined, aliases: [], allowAlias: async () => false });
// The account's passkeys come natively, in D4: the window asks for none.
offerAccountPasskeys(false);
offerLockChoices(LOCK_CHOICES);
speakAsTheApp();
startTheme();
// English first, as the web vault: a window never mixes two languages.
await startI18n('en');
await restart();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nProvider>
      <App />
    </I18nProvider>
  </StrictMode>,
);
