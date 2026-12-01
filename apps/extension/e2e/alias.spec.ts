/**
 * Email aliases in the real extension: the person's own alias service is
 * asked by the service worker, with their key, at the service's own origin
 * and nowhere else; nothing goes until they press for one; the key is kept
 * sealed once the service takes it; and a refusal, a limit, a service down or
 * a hostile answer is said plainly without losing what the form holds. The
 * services are played here, by Playwright, at their real addresses.
 */
import type { BrowserContext, Page, Request } from '@playwright/test';
import { addNew, diskDump, expect, setUp, test } from './fixtures.js';

const SL_KEY = 'sl_e2e_9f8e7d6c5b4a39281706f5e4d3c2b1a0';
const ADDY_KEY = 'addy_e2e_1|Zq8Wn3Vb6Xc9Lk2Jh5Gf8Dd1Ss4Aa7';
const SERVICES = /^https:\/\/(app\.simplelogin\.io|app\.addy\.io|relay\.firefox\.com)\//;

interface Asked {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** The three services, as told to answer; each request they hear is kept, and every request the browser makes besides. */
async function services(context: BrowserContext, answer: (url: URL, request: Request) => { status: number; body: string }) {
  const asked: Asked[] = [];
  const everywhere: Asked[] = [];
  context.on('request', (request) => everywhere.push({ url: request.url(), headers: request.headers(), body: request.postData() ?? '' }));
  await context.route(SERVICES, async (route) => {
    const request = route.request();
    asked.push({ url: request.url(), headers: await request.allHeaders(), body: request.postData() ?? '' });
    const { status, body } = answer(new URL(request.url()), request);
    await route.fulfill({ status, contentType: 'application/json', body });
  });
  return { asked, everywhere };
}

async function newLogin(popup: Page, title: string, site: string) {
  await addNew(popup, 'Login');
  await popup.getByLabel('Name', { exact: true }).fill(title);
  await popup.locator('#password').fill('Kept-As-Typed-7!');
  await popup.locator('#urls').fill(site);
}

async function logins(popup: Page): Promise<{ title: string; username: string }[]> {
  const status = (await popup.evaluate(() => chrome.runtime.sendMessage({ type: 'vault/status' }))) as { value: { data: { items: { title: string; username: string }[] } } };
  return status.value.data.items;
}

test('an alias from the person’s own service: asked by the worker with their key, sent nowhere else, kept sealed once taken', async ({ context, extensionId, worker }) => {
  const { asked, everywhere } = await services(context, (url, request) => {
    if (url.host === 'app.simplelogin.io' && request.headers()['authentication'] === SL_KEY) return { status: 201, body: JSON.stringify({ alias: 'sun.moon42@aleeas.com' }) };
    return { status: 401, body: '{"error":"Wrong api key"}' };
  });
  const popup = await setUp(context, extensionId);
  await newLogin(popup, 'Shop', 'https://accounts.shop.example.com/join?ref=me');

  await popup.getByRole('button', { name: 'Email alias' }).click();
  const maker = popup.getByTestId('alias-maker');
  await expect(maker.getByRole('button', { name: 'SimpleLogin' })).toHaveAttribute('aria-pressed', 'true');
  await expect(maker.getByText('SimpleLogin is told this login’s site, example.com, so you can tell your aliases apart there.')).toBeVisible();
  // Nothing goes to a service until its button is pressed.
  await expect(maker.getByRole('button', { name: 'Make an alias' })).toBeDisabled();
  expect(asked).toEqual([]);

  await maker.getByLabel('SimpleLogin API key').fill(SL_KEY);
  await maker.getByRole('button', { name: 'Make an alias' }).click();
  await expect(popup.getByLabel('Username or email')).toHaveValue('sun.moon42@aleeas.com');
  await expect(maker).toHaveCount(0);
  // The form kept what was typed in it while the alias was made.
  await expect(popup.getByLabel('Name', { exact: true })).toHaveValue('Shop');
  await expect(popup.locator('#password')).toHaveValue('Kept-As-Typed-7!');
  await popup.getByRole('button', { name: 'Save' }).click();
  await expect(popup.getByRole('button', { name: 'Add', exact: true })).toBeVisible();
  expect((await logins(popup)).find((item) => item.title === 'Shop')?.username).toBe('sun.moon42@aleeas.com');

  // One request, to SimpleLogin's API, with the key in its header and the site's domain alone.
  expect(asked).toHaveLength(1);
  expect(asked[0]!.url).toBe('https://app.simplelogin.io/api/alias/random/new?hostname=example.com');
  expect(asked[0]!.headers['authentication']).toBe(SL_KEY);
  expect(asked[0]!.headers['cookie']).toBeUndefined();
  // The key is kept as an API key, sealed: nowhere on disk in the clear.
  const disk = await diskDump(worker);
  expect(disk).not.toContain(SL_KEY);
  expect(disk).not.toContain('sun.moon42');

  // Next time it is the vault's key: no field asks for it.
  await newLogin(popup, 'Forum', 'https://forum.example.org');
  await popup.getByRole('button', { name: 'Email alias' }).click();
  await expect(maker.getByLabel('SimpleLogin API key')).toHaveCount(0);
  await maker.getByRole('button', { name: 'Make an alias' }).click();
  await expect(popup.getByLabel('Username or email')).toHaveValue('sun.moon42@aleeas.com');
  expect(asked[1]).toMatchObject({ url: 'https://app.simplelogin.io/api/alias/random/new?hostname=example.org', headers: expect.objectContaining({ authentication: SL_KEY }) });

  // Every request the browser made that carried the key went to SimpleLogin's API and nowhere else.
  const carrying = everywhere.filter((request) => JSON.stringify(request).includes(SL_KEY));
  expect(carrying.length).toBeGreaterThan(0);
  for (const request of carrying) expect(new URL(request.url).origin).toBe('https://app.simplelogin.io');
});

test('a wrong key, a limit, a service down and a hostile answer are each said plainly, and the form keeps what it holds', async ({ context, extensionId }) => {
  let mode: 'wrong' | 'limit' | 'down' | 'hostile' | 'right' = 'wrong';
  const { asked } = await services(context, (url) => {
    if (url.pathname === '/api/v1/domain-options') return mode === 'wrong' ? { status: 401, body: '{"message":"Unauthenticated."}' } : { status: 200, body: JSON.stringify({ data: ['anonaddy.me'], defaultAliasDomain: 'anonaddy.me' }) };
    if (mode === 'limit') return { status: 403, body: '{"message":"You have reached your limit"}' };
    if (mode === 'down') return { status: 503, body: '<html>down</html>' };
    if (mode === 'hostile') return { status: 201, body: JSON.stringify({ data: { email: '<img src=x onerror="document.title=1">@evil.example' } }) };
    return { status: 201, body: JSON.stringify({ data: { email: 'quiet.river@anonaddy.me' } }) };
  });
  const popup = await setUp(context, extensionId);
  await newLogin(popup, 'Bank', 'https://bank.example.com');
  await popup.getByLabel('Username or email').fill('typed-before@example.com');
  await popup.getByRole('button', { name: 'Email alias' }).click();
  const maker = popup.getByTestId('alias-maker');
  await maker.getByRole('button', { name: 'addy.io' }).click();
  await maker.getByLabel('addy.io API key').fill(ADDY_KEY);
  const make = maker.getByRole('button', { name: 'Make an alias' });
  const said = maker.getByRole('alert');

  await make.click();
  await expect(said).toHaveText('addy.io did not take this API key. Paste the one from your addy.io settings.');
  // A key refused is not kept: the field still asks for one.
  await expect(maker.getByLabel('addy.io API key')).toBeVisible();

  mode = 'limit';
  await make.click();
  await expect(said).toHaveText('Your plan at addy.io makes no more aliases. Reuse one there, or change your plan at addy.io.');
  mode = 'down';
  await make.click();
  await expect(said).toHaveText('addy.io did not answer. Check your connection and try again.');
  mode = 'hostile';
  await make.click();
  await expect(said).toHaveText('addy.io did not make an alias. Try again, or make one at addy.io and type it in.');

  // Through all of it, the form is as it was, and nothing from an answer reached the page.
  await expect(popup.getByLabel('Username or email')).toHaveValue('typed-before@example.com');
  await expect(popup.getByLabel('Name', { exact: true })).toHaveValue('Bank');
  await expect(popup.locator('#password')).toHaveValue('Kept-As-Typed-7!');
  expect(await popup.title()).not.toBe('1');
  await expect(popup.locator('img[src="x"]')).toHaveCount(0);

  mode = 'right';
  await make.click();
  await expect(popup.getByLabel('Username or email')).toHaveValue('quiet.river@anonaddy.me');
  expect(asked.filter((request) => request.url === 'https://app.addy.io/api/v1/aliases').at(-1)!.body).toBe(JSON.stringify({ domain: 'anonaddy.me', description: 'example.com' }));
});
