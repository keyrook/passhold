import { onEdge } from '../lib/name.js';

/**
 * The browser's own password settings, where its passwords are exported and
 * its offer to save is turned off. A page cannot link there; the extension
 * opens it as a tab. Firefox lets no extension open its page of logins.
 *
 * Passhold could turn the offer off itself only with the `privacy`
 * permission, which Chrome words as changing privacy settings: for a password
 * manager, a request worse than the two prompts.
 */
const BROWSER_PASSWORDS = { chrome: 'chrome://password-manager/settings', edge: 'edge://settings/passwords' };

export const openBrowserPasswords = (): void => void chrome.tabs.create({ url: onEdge() ? BROWSER_PASSWORDS.edge : BROWSER_PASSWORDS.chrome });
