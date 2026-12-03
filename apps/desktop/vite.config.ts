import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, normalizePath, type Plugin } from 'vite';
import { accountPageFor, accountRpFor, checkApi, OFFICIAL_API, sendPageFor } from '../extension/scripts/api.mjs';

const here = import.meta.dirname;
const api = checkApi(process.env.KEYROOK_API ?? OFFICIAL_API);
const version = (JSON.parse(readFileSync(resolve(here, 'package.json'), 'utf8')) as { version: string }).version;
/** The system the app is built on, and so built for: each is built on its own. */
const platform = ({ darwin: 'macos', win32: 'windows', linux: 'linux' } as Record<string, string>)[process.platform] ?? 'linux';
/** The checks of D0 (src/probe.ts), built only into a build made to run them: `npm run probe`. */
const probe = process.env.PASSHOLD_PROBE === '1';
// Vite names a module by a path with forward slashes on every system: compared as Vite writes them,
// or on Windows (D:\… beside D:/…) the web vault's own worker would be built into the app unnoticed.
const webWorker = normalizePath(resolve(here, '../web/src/worker/index.ts'));
const ownWorker = normalizePath(resolve(here, 'src/worker.ts'));

/**
 * The web vault's page starts its own worker (`client.ts`), which reaches the
 * account's server with `fetch`. Here the page starts the desktop's worker
 * instead (`src/worker.ts`), which hands every request to the app: the same
 * engine, another way out. The window's policy refuses the web vault's
 * `fetch`, so a build that kept its worker would only ever be offline: the
 * build fails instead.
 */
function desktopWorker(): Plugin {
  let swapped = false;
  return {
    name: 'passhold-desktop-worker',
    enforce: 'pre',
    // The window's build only: the scripts that vite-node runs with this config start no worker.
    apply: 'build',
    async resolveId(source, importer, options) {
      const [path, query] = source.split('?');
      if (query === undefined || !query.includes('worker') || !importer) return null;
      const target = await this.resolve(path!, importer, { ...options, skipSelf: true });
      if (!target || normalizePath(target.id) !== webWorker) return null;
      swapped = true;
      return `${ownWorker}?${query}`;
    },
    load(id) {
      if (normalizePath(id.split('?')[0]!) === webWorker) this.error('The web vault’s own worker reached the app’s build: its requests would never leave the window.');
      return null;
    },
    buildEnd(error) {
      if (!error && !swapped) this.error('The page never asked for its worker: the desktop’s was not built in.');
    },
  };
}

/**
 * The window of Passhold for desktop: the web vault's screens and worker,
 * bundled into the app (src-tauri), not minified, so it reads beside its
 * source. Its one server is the account's, named at build time and checked as
 * the extension's is (../extension/scripts/api.mjs); the app, not the window,
 * reaches it.
 */
export default defineConfig({
  root: here,
  base: '/',
  plugins: [desktopWorker(), react(), tailwindcss()],
  resolve: {
    alias: {
      '@passhold/core': resolve(here, '../../packages/core/src/index.ts'),
      '@keyrook/account': resolve(here, '../../vendor/keyrook-account/src/index.ts'),
      '@keyrook/brand': resolve(here, '../../vendor/keyrook-brand/src/index.ts'),
    },
  },
  worker: { format: 'es' },
  build: {
    outDir: resolve(here, '../../.tmp/desktop-web'),
    emptyOutDir: true,
    target: ['es2022', 'safari16', 'chrome111'],
    minify: false,
    sourcemap: false,
    modulePreload: { polyfill: false },
    assetsInlineLimit: 0,
    rollupOptions: {
      input: { index: resolve(here, 'index.html'), ...(probe ? { probe: resolve(here, 'probe.html') } : {}) },
      output: {
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
    __KEYROOK_API__: JSON.stringify(api),
    __KEYROOK_ACCOUNT_PAGE__: JSON.stringify(accountPageFor(api)),
    __KEYROOK_ACCOUNT_RP__: JSON.stringify(accountRpFor(api)),
    __KEYROOK_SEND_PAGE__: JSON.stringify(sendPageFor(api)),
    __PASSHOLD_VERSION__: JSON.stringify(version),
    __PASSHOLD_PLATFORM__: JSON.stringify(platform),
    // The checks read the plan at every question, to see one end within a run; the app, at most once a minute.
    __PASSHOLD_PLAN_FRESH_MS__: JSON.stringify(probe ? 0 : 60_000),
  },
});
