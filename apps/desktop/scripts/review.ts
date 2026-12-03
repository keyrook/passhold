/**
 * The desktop's own screens, light and dark, into .tmp/desktop-review/ (src/review.tsx): each question a
 * program can put to the person, the SSH agent's panel, and the locked vault with each fingerprint. Drawn by Chromium, as the web vault's review
 * is; the app's own web views (WKWebView, WebView2, WebKitGTK) draw the same styles.
 */
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const here = resolve(import.meta.dirname, '..');
const out = resolve(here, '../../.tmp/desktop-review');
mkdirSync(out, { recursive: true });
const server = await createServer({ configFile: resolve(here, 'vite.config.ts'), server: { port: 5181, strictPort: true }, logLevel: 'warn' });
await server.listen();
const browser = await chromium.launch();
try {
  for (const theme of ['light', 'dark'] as const) {
    const page = await browser.newPage({ viewport: { width: 1040, height: 720 }, colorScheme: theme });
    for (const show of ['sign', 'sign-hello', 'sign-touch', 'forwarded', 'cli', 'cli-touch', 'cli-linux', 'panel', 'panel-configured', 'panel-windows', 'panel-taken', 'panel-paid']) {
      await page.goto(`http://localhost:5181/review.html?show=${show}&theme=${theme}`);
      await page.getByRole('alertdialog').waitFor();
      await page.screenshot({ path: resolve(out, `${show}-${theme}.png`) });
    }
    for (const show of ['unlock-touch-offer', 'unlock-touch', 'unlock-touch-gone', 'unlock-hello-offer', 'unlock-none']) {
      await page.goto(`http://localhost:5181/review.html?show=${show}&theme=${theme}`);
      await page.getByTestId('unlock').getByRole('heading').waitFor();
      await page.screenshot({ path: resolve(out, `${show}-${theme}.png`) });
    }
    await page.setViewportSize({ width: 400, height: 560 });
    await page.goto(`http://localhost:5181/review.html?show=sign&theme=${theme}`);
    await page.getByRole('alertdialog').waitFor();
    await page.screenshot({ path: resolve(out, `sign-narrow-${theme}.png`) });
    await page.goto(`http://localhost:5181/review.html?show=unlock-touch-offer&theme=${theme}`);
    await page.getByTestId('unlock').getByRole('heading').waitFor();
    await page.screenshot({ path: resolve(out, `unlock-touch-offer-narrow-${theme}.png`) });
    await page.close();
  }
} finally {
  await browser.close();
  await server.close();
}
console.log(`✓ ${out}`);
