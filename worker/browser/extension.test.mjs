// End to end with the real extension: the site's Sync button -> bridge -> service worker ->
// threads.com/saved#sync (served from the synthetic fixture) -> harvest at real pace -> POST through
// the site tab -> run recorded -> site shows the result -> the Threads tab closes.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { chromium } from './pw.mjs';
import { startDevServer } from '../scripts/dev-server.mjs';

const EXTENSION = fileURLToPath(new URL('../../extension', import.meta.url));
const fixture = (await readFile(new URL('./fixtures/threads-saved.html', import.meta.url), 'utf8'))
  .replace("q.get('count') ?? 60", "q.get('count') ?? 12")
  .replace("q.get('batch') ?? 15", "q.get('batch') ?? 12");

// Playwright's request routing does not reach tabs the extension opens, so www.threads.com is
// mapped to a local HTTPS server (self-signed certificate made per run) that serves the fixture.
let dev, context, profile, threads;
before(async () => {
  dev = await startDevServer({ port: 0, quiet: true, doSeed: true });
  profile = await mkdtemp(join(tmpdir(), 'socials-ext-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(profile, 'key.pem'), '-out', join(profile, 'cert.pem'), '-days', '1', '-subj', '/CN=www.threads.com'], { stdio: 'ignore' });
  threads = createServer({ key: await readFile(join(profile, 'key.pem')), cert: await readFile(join(profile, 'cert.pem')) }, (req, res) => {
    if (req.url.startsWith('/embed.js')) return res.writeHead(200, { 'content-type': 'text/javascript' }).end('');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(fixture);
  });
  await new Promise((r) => threads.listen(0, '127.0.0.1', r));
  context = await chromium.launchPersistentContext(join(profile, 'chrome'), {
    channel: 'chromium',
    headless: true,
    ignoreHTTPSErrors: true,
    args: [
      `--disable-extensions-except=${EXTENSION}`,
      `--load-extension=${EXTENSION}`,
      `--host-resolver-rules=MAP www.threads.com:443 127.0.0.1:${threads.address().port}`,
      '--proxy-bypass-list=www.threads.com;localhost;127.0.0.1',
      '--proxy-server=direct://',
      '--ignore-certificate-errors',
    ],
  });
  await context.addCookies([{ name: 'socials_dev_owner', value: '1', url: dev.url }]);
});
after(async () => {
  await context?.close();
  await dev?.close();
  threads?.close();
  if (profile) await rm(profile, { recursive: true, force: true });
});

test('Sync button runs a full sync through the extension and closes the Threads tab', { timeout: 120_000 }, async () => {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  assert.equal(new URL(worker.url()).host, 'hmjkjjhnbjdolgjolkcokkclblebihno', 'manifest key pins the extension ID');

  // johnapaz.com also hosts the GitHub Pages site, so the bridge runs only under /socials/.
  const elsewhere = await context.newPage();
  await elsewhere.goto(`${dev.url}/socials-not/`);
  await elsewhere.waitForTimeout(500);
  assert.equal(await elsewhere.evaluate(() => document.documentElement.dataset.socialsExtension ?? null), null, 'no bridge outside /socials/');
  await elsewhere.close();

  const site = await context.newPage();
  await site.goto(`${dev.url}/socials/#saved`);
  await site.waitForFunction(() => document.documentElement.dataset.socialsExtension);
  await site.getByRole('button', { name: 'Sync', exact: true }).click();

  const threadsTab = await context.waitForEvent('page', { timeout: 10_000 });
  await threadsTab.waitForURL('https://www.threads.com/saved#sync');
  const started = Date.now();
  await threadsTab.waitForEvent('close', { timeout: 90_000 });
  const elapsed = Date.now() - started;

  await site.getByText(/Sync finished: 12 found, 12 new, 16 no longer saved/).waitFor({ timeout: 10_000 });
  const runs = (await (await site.request.get(`${dev.url}/socials/api/owner/threads/sync-runs`)).json()).items;
  assert.equal(runs[0].mode, 'full');
  assert.equal(runs[0].trigger, 'button');
  assert.equal(runs[0].found, 12);
  // The fixture's 12 posts replace the 16 seeded saves (12/16 is above the 50% removal guard).
  assert.equal(runs[0].complete, true);
  assert.equal(runs[0].removed, 16);
  assert.ok(elapsed >= 8 * 2500, `harvest respected the human pace (${elapsed} ms)`);
  assert.ok(elapsed < 60_000, `sync finished well within a minute for a small list (${elapsed} ms)`);

  // A second press within 10 minutes is refused with a clear message instead of re-scraping.
  await site.getByRole('button', { name: 'Sync', exact: true }).click();
  await site.getByText(/A full sync ran less than 10 minutes ago/).waitFor({ timeout: 10_000 });
});

test('the 10-minute limit starts when a full harvest may scroll, even if it never finishes', { timeout: 120_000 }, async () => {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const active = () => worker.evaluate(async () => (await chrome.storage.session.get('active')).active ?? null);
  await worker.evaluate(() => chrome.storage.local.remove('lastFullAt'));

  // Opened by hand, then closed partway: it scrolled Threads, uploaded nothing and is incomplete.
  const first = await context.newPage();
  await first.goto('https://www.threads.com/saved?delay=2000#sync');
  await first.waitForFunction(() => document.querySelector('a[href*="/post/"]'));
  await expectSoon(async () => (await active())?.threadsTabId != null, 'the first run took the lock');
  await first.close();
  await expectSoon(async () => (await active()) === null, 'closing the tab released the lock');

  // An immediate second full run is refused before any scrolling.
  const second = await context.newPage();
  await second.goto('https://www.threads.com/saved#sync');
  await second.waitForFunction(() => document.querySelector('a[href*="/post/"]'));
  await second.waitForTimeout(6000);
  assert.equal(await active(), null, 'a second full harvest was not permitted');
  assert.equal(await second.evaluate(() => document.getElementById('scroller').scrollTop), 0, 'the second tab did not scroll');
  await second.close();

  // A page that shows no posts at all (signed out, say) scrolled nothing, so the limit is handed back.
  await worker.evaluate(() => chrome.storage.local.remove('lastFullAt'));
  const empty = await context.newPage();
  await empty.goto('https://www.threads.com/saved?count=0#sync');
  await expectSoon(async () => (await active()) === null && (await worker.evaluate(async () => (await chrome.storage.local.get('lastFullAt')).lastFullAt)) === 0, 'the limit was handed back', 40_000);
  await empty.close();
});

async function expectSoon(check, message, timeout = 15_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.fail(`timed out: ${message}`);
}
