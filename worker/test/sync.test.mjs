import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeItem, parsePostUrl, unwrapLink } from '../src/normalize.mjs';
import { EXT_ID, call, item, makeApp, makeEnv, sync } from './helpers.mjs';

const saves = async (app, env, q = '') => (await call(app, env, `/socials/api/owner/threads/saves${q}`, { owner: true })).data.items;

test('normalises post URLs and unwraps outbound links', () => {
  assert.deepEqual(parsePostUrl('https://www.threads.net/@john.paz/post/DAbc123x?xmt=1'), { code: 'DAbc123x', handle: 'john.paz', url: 'https://www.threads.com/@john.paz/post/DAbc123x' });
  assert.equal(parsePostUrl('/@someone/post/ABCDE/media').url, 'https://www.threads.com/@someone/post/ABCDE');
  assert.equal(parsePostUrl('https://evil.example/@a/post/ABCDE'), null);
  assert.equal(parsePostUrl('https://www.threads.com/@a/reply/ABCDE'), null);
  assert.equal(unwrapLink('https://l.threads.com/?u=https%3A%2F%2Fexample.com%2Ftool%3Futm_source%3Dthreads%26a%3D1&e=x'), 'https://example.com/tool?a=1');
  assert.equal(unwrapLink('https://www.threads.com/@x'), null);
  assert.equal(unwrapLink('javascript:alert(1)'), null);
  const n = normalizeItem({ url: 'https://www.threads.com/@a/post/ABCDE', links: ['https://example.com'], mediaKind: 'nope', position: -2 }, 4);
  assert.equal(n.mediaKind, 'link');
  assert.equal(n.position, 4);
});

test('first complete sync backfills; later syncs add, restore and remove', async () => {
  const app = makeApp();
  const env = makeEnv();
  const first = Array.from({ length: 30 }, () => item());
  let r = await sync(app, env, first);
  assert.equal(r.status, 200);
  assert.equal(r.data.new, 30);
  assert.equal(r.data.removed, 0);
  let list = await saves(app, env);
  assert.equal(list.length, 30);
  assert.ok(list.every((s) => s.backfill));
  assert.equal(list[0].code, first[0].url.split('/').at(-1), 'Saved-page order is kept');

  app.clock.advance(3600_000);
  const fresh = item();
  r = await sync(app, env, [fresh, ...first.slice(0, 19)], { mode: 'quick', complete: false });
  assert.equal(r.data.new, 1);
  assert.equal(r.data.removed, 0, 'quick sync never removes');
  list = await saves(app, env);
  assert.equal(list[0].code, fresh.url.split('/').at(-1), 'newest first');
  assert.equal(list[0].backfill, false);

  app.clock.advance(3600_000);
  // John unsaved two posts on Threads: a complete full harvest without them marks them removed.
  const remaining = [fresh, ...first.slice(2)];
  r = await sync(app, env, remaining);
  assert.equal(r.data.removed, 2);
  assert.equal((await saves(app, env)).length, 29);
  const all = await saves(app, env, '?includeRemoved=1');
  assert.equal(all.filter((s) => s.removedAt).length, 2);

  // Saved again: restored, metadata kept.
  app.clock.advance(3600_000);
  r = await sync(app, env, [first[0], ...remaining], { mode: 'quick', complete: false });
  assert.equal(r.data.restored, 1);
  assert.equal((await saves(app, env)).length, 30);
});

test('a "complete" harvest that finds too few saves skips removals', async () => {
  const app = makeApp();
  const env = makeEnv();
  const first = Array.from({ length: 20 }, () => item());
  await sync(app, env, first);
  const r = await sync(app, env, first.slice(0, 5));
  assert.equal(r.data.removed, 0);
  assert.match(r.data.note, /partial harvest/);
  const runs = (await call(app, env, '/socials/api/owner/threads/sync-runs', { owner: true })).data.items;
  assert.equal(runs[0].complete, false);
  assert.match(runs[0].error, /removals skipped/);
});

test('near-identical posts share a duplicate group', async () => {
  const app = makeApp();
  const env = makeEnv();
  const text = 'Ten free design resources every designer should bookmark: color palettes, icon libraries, mockups, fonts and inspiration galleries';
  await sync(app, env, [item({ text, code: 'DupAAAAA1' }), item({ text: 'Unrelated post about cooking pasta with fresh basil and garlic tonight', code: 'Other0001' })]);
  await sync(app, env, [item({ text: `${text}!`, code: 'DupAAAAA2' })], { mode: 'quick', complete: false });
  const list = await saves(app, env);
  const a = list.find((s) => s.code === 'DupAAAAA1');
  const b = list.find((s) => s.code === 'DupAAAAA2');
  assert.equal(a.dupGroup, 'DupAAAAA1');
  assert.equal(b.dupGroup, 'DupAAAAA1');
  assert.equal(list.find((s) => s.code === 'Other0001').dupGroup, null);
});

test('sync rejects bad payloads and foreign origins, accepts the extension', async () => {
  const app = makeApp();
  const env = makeEnv();
  const body = { mode: 'quick', items: [item()] };
  const post = (options) => call(app, env, '/socials/api/owner/threads/saves/sync', { method: 'POST', owner: true, body, ...options });
  assert.equal((await post({ origin: 'https://evil.example' })).status, 403);
  assert.equal((await post({ origin: null })).status, 403);
  assert.equal((await post({ origin: 'chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz' })).status, 403);
  assert.equal((await post({ origin: `chrome-extension://${EXT_ID}` })).status, 200);
  assert.equal((await post({ owner: false })).status, 401);
  assert.equal((await call(app, env, '/socials/api/owner/threads/saves/sync', { method: 'POST', owner: true, body: { mode: 'sideways', items: [] } })).status, 400);
  const notJson = await app.handler.fetch(
    new Request('http://localhost:8787/socials/api/owner/threads/saves/sync', { method: 'POST', headers: { cookie: 'socials_dev_owner=1', origin: 'http://localhost:8787', 'content-type': 'text/plain' }, body: '{}' }),
    env,
    { waitUntil() {} },
  );
  assert.equal(notJson.status, 415);
});

test('new saves are handed to enrichment after sync', async () => {
  const seen = [];
  const app = makeApp({ enrich: async (_env, ids) => (seen.push(ids), { enriched: ids.length }) });
  const env = makeEnv({ ANTHROPIC_API_KEY: 'test' });
  await sync(app, env, [item(), item()]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].length, 2);
});

test('a complete harvest that fails partway is never the last full sync', async () => {
  const app = makeApp();
  const env = makeEnv();
  const db = env.DB;
  // Fail after the saves are inserted, so the run row exists and began as complete.
  const failing = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql) => (/INSERT OR IGNORE INTO save_meta/.test(sql) ? (() => { throw new Error('synthetic D1 failure'); })() : target.prepare(sql));
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const r = await sync(app, { ...env, DB: failing }, [item(), item()]);
  assert.equal(r.status, 500);
  const status = (await call(app, env, '/socials/api/owner/status', { owner: true })).data.sync;
  assert.equal(status.last.error, 'synthetic D1 failure');
  assert.equal(status.last.complete, false, 'a failed run is not complete');
  assert.equal(status.lastFull, null, 'so sync on load is not suppressed for six hours');

  await sync(app, env, [item()]);
  const after = (await call(app, env, '/socials/api/owner/status', { owner: true })).data.sync;
  assert.ok(after.lastFull && after.lastFull.error === null, 'a later good run counts');
});

test('retrying a sync that failed before metadata was written repairs every card', async () => {
  const app = makeApp();
  const env = makeEnv();
  const db = env.DB;
  const failing = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql) => (/INTO save_meta/.test(sql) ? (() => { throw new Error('synthetic D1 failure'); })() : target.prepare(sql));
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const harvest = [item(), item(), item()];
  assert.equal((await sync(app, { ...env, DB: failing }, harvest)).status, 500);
  const retry = await sync(app, env, harvest);
  assert.equal(retry.status, 200);
  assert.equal(retry.data.new, 0, 'the saves already existed');
  const { n } = await db.prepare('SELECT COUNT(*) AS n FROM save_meta').first();
  assert.equal(n, 3, 'every save has its metadata row');
  const [first] = await saves(app, env);
  const edit = await call(app, env, `/socials/api/owner/threads/saves/${first.id}`, { method: 'PATCH', owner: true, body: { themes: ['mine'] } });
  assert.equal(edit.status, 200, 'cards are editable again');
});
