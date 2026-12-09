// The harvester against a synthetic threads.com/saved page: a scrolling div, lazy batches and a
// virtualized list. Runs the real extension/harvest.js through its test hook with short waits.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { chromium } from './pw.mjs';

const fixture = await readFile(new URL('./fixtures/threads-saved.html', import.meta.url), 'utf8');
const harvestJs = await readFile(new URL('../../extension/harvest.js', import.meta.url), 'utf8');
let browser;
before(async () => (browser = await chromium.launch()));
after(async () => browser?.close());

async function open(query, viewport = { width: 900, height: 800 }) {
  const page = await browser.newPage({ viewport });
  await page.route('https://fixture.test/**', (route) => route.fulfill({ contentType: 'text/html', body: fixture }));
  await page.goto(`https://fixture.test/saved?${query}`);
  await page.evaluate((src) => {
    globalThis.__SOCIALS_HARVEST_TEST__ = {};
    (0, eval)(src);
  }, harvestJs);
  return page;
}

test('full harvest collects every post from a virtualized, lazily loaded list', async () => {
  const page = await open('count=60&batch=15&delay=150&window=10');
  const result = await page.evaluate(() => __SOCIALS_HARVEST_TEST__.api.harvest('full', { stepWait: 250, emptyRounds: 4 }));
  assert.equal(result.complete, true);
  assert.equal(result.items.length, 60);
  assert.equal(new Set(result.items.map((i) => i.url)).size, 60);
  const first = result.items[0];
  assert.equal(first.url, 'https://www.threads.com/@paletteperson/post/Syn0000Q');
  assert.equal(first.postedAt, '2026-11-30T00:00:00.000Z');
  assert.match(first.text, /Synthetic saved post 0: a note about color palettes/);
  assert.doesNotMatch(first.text, /\bLike\b|\bRepost\b|paletteperson/);
  assert.equal(first.mediaKind, 'carousel'); // post 0 has two media images
  assert.equal(result.items[3].mediaKind, 'image');
  assert.equal(result.items[1].mediaKind, 'text');
  assert.match(first.links[0], /^https:\/\/l\.threads\.com\/\?u=/);
  await page.close();
});

test('a full harvest that starts partway down the list goes back to the top first', async () => {
  // A tall window makes the first step (70% of a screen) longer than the rows the list keeps
  // rendered above the viewport, so starting there would skip posts.
  const page = await open('count=60&batch=60&delay=50&window=14', { width: 900, height: 1400 });
  await page.evaluate(async () => {
    const scroller = document.getElementById('scroller');
    await new Promise((r) => setTimeout(r, 300));
    scroller.scrollTop = 2800; // 20 rows down, as a restored scroll position would be
    scroller.dispatchEvent(new Event('scroll'));
  });
  const result = await page.evaluate(() => __SOCIALS_HARVEST_TEST__.api.harvest('full', { stepWait: 250, emptyRounds: 4 }));
  assert.equal(result.items.length, 60);
  assert.ok(result.items.some((i) => i.url.endsWith('/Syn0000Q')), 'the first post is collected');
  assert.equal(result.complete, true);
  await page.close();
});

test('quick harvest takes the top posts without scrolling', async () => {
  const page = await open('count=60&batch=30&window=40');
  const result = await page.evaluate(() => __SOCIALS_HARVEST_TEST__.api.harvest('quick', { stepWait: 100 }));
  assert.equal(result.complete, false);
  assert.ok(result.items.length > 0 && result.items.length <= 20);
  assert.equal(await page.evaluate(() => document.getElementById('scroller').scrollTop), 0);
  await page.close();
});

test('a post that quotes another is captured; the quoted post is also harvested (documented limit)', async () => {
  const page = await open('count=8&batch=8&window=20&quote=1');
  const result = await page.evaluate(() => __SOCIALS_HARVEST_TEST__.api.harvest('full', { stepWait: 100, emptyRounds: 2 }));
  const urls = result.items.map((i) => i.url);
  assert.ok(urls.includes('https://www.threads.com/@toolhunter/post/Syn0003Q'));
  assert.equal(urls.filter((u) => u.includes('Syn')).length, 8);
  // Known limit: a quoted post inside a saved post has its own timestamp link, so it is harvested
  // as if saved. See docs/sync.md.
  assert.ok(urls.includes('https://www.threads.com/@quoted/post/QuotedPost1'));
  await page.close();
});

test('an empty page reports no posts instead of a complete empty harvest', async () => {
  const page = await browser.newPage();
  await page.route('https://fixture.test/**', (route) => route.fulfill({ contentType: 'text/html', body: '<a href="/login">Log in</a><input type="password">' }));
  await page.goto('https://fixture.test/saved');
  await page.evaluate((src) => {
    globalThis.__SOCIALS_HARVEST_TEST__ = {};
    (0, eval)(src);
  }, harvestJs.replace('FIRST_POSTS_TIMEOUT_MS = 20_000', 'FIRST_POSTS_TIMEOUT_MS = 600'));
  const result = await page.evaluate(() => __SOCIALS_HARVEST_TEST__.api.harvest('full', { stepWait: 50 }));
  assert.deepEqual(result, { items: [], complete: false, error: 'threads_signed_out' });
  await page.close();
});

// A plain document-scrolling page: `before` posts, a tall stretch with no posts, then `after`
// posts that load only once the scroll nears the bottom (like Threads' lazy batches).
async function openPlain({ before = 4, gap = 9000, after = 4, locked = false } = {}) {
  const post = (i) => `<article style="height:160px"><a href="/@gapper/post/Gap${String(i).padStart(4, '0')}"><time datetime="2026-11-0${(i % 9) + 1}T00:00:00Z">1d</time></a><p>Synthetic gap post ${i}</p></article>`;
  const later = Array.from({ length: after }, (_, i) => post(before + i)).join('');
  const body = `<!doctype html><html><body>
    ${Array.from({ length: before }, (_, i) => post(i)).join('')}
    <div style="height:${gap}px">A long stretch with no posts</div><div id="more"></div>
    <script>
      const later = ${JSON.stringify(later)};
      addEventListener('scroll', () => {
        ${locked ? 'scrollTo(0, 0); return;' : ''}
        const more = document.getElementById('more');
        if (!more.innerHTML && scrollY + innerHeight > document.documentElement.scrollHeight - 400) more.innerHTML = later;
      });
    </script></body></html>`;
  const page = await browser.newPage({ viewport: { width: 900, height: 800 } });
  await page.route('https://fixture.test/**', (route) => route.fulfill({ contentType: 'text/html', body }));
  await page.goto('https://fixture.test/saved');
  await page.evaluate((src) => {
    globalThis.__SOCIALS_HARVEST_TEST__ = {};
    (0, eval)(src);
  }, harvestJs);
  return page;
}

test('empty rounds count only at the bottom: a long stretch with no posts does not end the run', async () => {
  const page = await openPlain({ before: 4, gap: 9000, after: 4 });
  const result = await page.evaluate(() => __SOCIALS_HARVEST_TEST__.api.harvest('full', { stepWait: 50, emptyRounds: 3 }));
  assert.equal(result.items.length, 8);
  assert.equal(result.complete, true);
  await page.close();
});

test('a list that stops scrolling before the bottom ends incomplete', async () => {
  const page = await openPlain({ before: 3, gap: 9000, after: 3, locked: true });
  const result = await page.evaluate(() => __SOCIALS_HARVEST_TEST__.api.harvest('full', { stepWait: 50, emptyRounds: 3 }));
  assert.equal(result.complete, false);
  assert.equal(result.items.length, 3);
  await page.close();
});

test('leaving Saved mid-run cancels the harvest and submits nothing', async () => {
  const page = await open('count=60&batch=15&delay=150&window=10');
  const result = await page.evaluate(async () => {
    const run = __SOCIALS_HARVEST_TEST__.api.harvest('full', { stepWait: 250, emptyRounds: 4 });
    setTimeout(() => history.pushState({}, '', '/@someone'), 900);
    return run;
  });
  assert.deepEqual(result, { items: [], complete: false, error: 'navigated_away' });
  await page.close();
});
