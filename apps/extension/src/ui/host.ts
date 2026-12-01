import { ALIAS_PROVIDERS, type AliasProviderId } from '@passhold/core';

/**
 * What the page around a shared screen can do. The extension's popup sends
 * its owner to the settings tab for what it cannot hold — a file chooser, a
 * Send — while the web vault holds no settings tab, and offers only what it
 * does at launch: a Send waits until after it. Set once, before the first render, by the web vault's page.
 */
export interface Host {
  /** Whether a Send of a login is offered here at all. */
  send: boolean;
  /** Opens the settings tab at `hash` (`files=<id>`, `send=<id>`). */
  openSettings(hash: string): void;
  /** The email alias services offered here: a web page reaches only those whose API answers pages. */
  aliases: readonly AliasProviderId[];
  /**
   * Whether Passhold may reach that service's API from here, asked on the
   * click that wants an alias: the extension's optional host permission,
   * which its service worker checks again before it sends a thing.
   */
  allowAlias(origin: string): Promise<boolean>;
  /** Said under the services where one is left out here, and why. */
  aliasNote?: string;
}

let host: Host = {
  send: true,
  openSettings: (hash) => void chrome.tabs.create({ url: chrome.runtime.getURL(`options.html#${hash}`) }),
  aliases: ALIAS_PROVIDERS.map((provider) => provider.id),
  // Asked at once, with nothing awaited first: Firefox takes the request only
  // inside the click's own handler, Chrome while the click is fresh. Granted
  // already, it answers yes without asking again.
  allowAlias: (origin) => chrome.permissions.request({ origins: [`${origin}/*`] }),
};

export function setHost(next: Host): void {
  host = next;
}

export function currentHost(): Host {
  return host;
}
