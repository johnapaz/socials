// Acceptance: public visitors never see private fields. Seeds sentinel strings into every private field, then
// requests every public route (and every owner route without auth) and checks none of them leaks.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { call, item, makeApp, makeEnv, sync } from './helpers.mjs';

const SECRET = 'PRIVATE-SENTINEL-7f3a';

async function seeded() {
  const app = makeApp();
  const env = makeEnv();
  await sync(app, env, [
    item({ code: 'PublicOne1', text: `${SECRET} scraped text of a public save`, links: [`https://example.com/${SECRET}`] }),
    item({ code: 'PrivateOne', text: `${SECRET} scraped text of a private save` }),
  ]);
  const list = (await call(app, env, '/socials/api/owner/threads/saves', { owner: true })).data.items;
  const pub = list.find((s) => s.code === 'PublicOne1');
  const priv = list.find((s) => s.code === 'PrivateOne');
  await env.DB.prepare(
    `UPDATE save_meta SET gist = ?, next_step = ?, private_note = ?, project_matches = ?, tools = ?, status = 'doing', model = ?, enrich_error = ? WHERE save_id IN (?, ?)`,
  )
    .bind(`${SECRET} gist`, `${SECRET} step`, `${SECRET} note`, JSON.stringify([{ spaceId: SECRET, why: SECRET }]), JSON.stringify([{ name: SECRET, url: null }]), SECRET, SECRET, pub.id, priv.id)
    .run();
  const patch = await call(app, env, `/socials/api/owner/threads/saves/${pub.id}`, { method: 'PATCH', owner: true, body: { isPublic: true, publicNote: 'Worth a look', themes: ['design tools'] } });
  assert.equal(patch.status, 200);
  await env.DB.prepare(`INSERT INTO actions (save_id, kind, state, voy_id, voy_space_id, created_at, updated_at) VALUES (?, 'voy_task', 'done', ?, ?, 'x', 'x')`).bind(pub.id, SECRET, SECRET).run();
  await env.DB.prepare(`INSERT INTO posts (id, permalink, text, kind, posted_at, fetched_at) VALUES ('1', 'https://www.threads.com/@john/post/AAAAA', 'my own public post', 'post', '2026-12-08T10:00:00Z', 'x')`).run();
  return { app, env };
}

const PUBLIC_ROUTES = ['/socials/api/health', '/socials/api/me', '/socials/api/public/threads/feed', '/socials/api/public/threads/feed?type=media&q=a&sort=engaged', '/socials/api/public/threads/stats', '/socials/api/public/threads/shelf'];
const OWNER_ROUTES = ['/socials/api/owner/status', '/socials/api/owner/threads/saves', '/socials/api/owner/threads/saves?includeRemoved=1', '/socials/api/owner/threads/sync-runs', '/socials/api/owner/threads/toolbox', '/socials/api/owner/voy/targets'];

test('public routes never expose private fields', async () => {
  const { app, env } = await seeded();
  for (const path of PUBLIC_ROUTES) {
    const r = await call(app, env, path);
    assert.ok(r.status < 500, `${path} answered ${r.status}`);
    assert.ok(!JSON.stringify(r.data).includes(SECRET), `${path} leaked a private field`);
  }
});

test('the shelf lists only public saves, with only public fields', async () => {
  const { app, env } = await seeded();
  const shelf = (await call(app, env, '/socials/api/public/threads/shelf')).data.items;
  assert.equal(shelf.length, 1);
  assert.deepEqual(Object.keys(shelf[0]).sort(), ['code', 'handle', 'publicNote', 'themes', 'url']);
  assert.equal(shelf[0].publicNote, 'Worth a look');
  assert.deepEqual(shelf[0].themes, ['design tools']);
  assert.equal(shelf[0].url, 'https://www.threads.com/@someone/post/PublicOne1');
});

test('owner routes refuse visitors without leaking', async () => {
  const { app, env } = await seeded();
  for (const path of OWNER_ROUTES) {
    const r = await call(app, env, path);
    assert.equal(r.status, 401, path);
    assert.ok(!JSON.stringify(r.data).includes(SECRET), `${path} leaked while refusing`);
  }
  for (const [path, method] of [['/socials/api/owner/threads/saves/1', 'PATCH'], ['/socials/api/owner/threads/saves/sync', 'POST'], ['/socials/api/owner/threads/saves/1/voy', 'POST'], ['/socials/api/owner/threads/enrich', 'POST']]) {
    assert.equal((await call(app, env, path, { method, body: {} })).status, 401, `${method} ${path}`);
  }
});

test('public routes are read-only', async () => {
  const { app, env } = await seeded();
  assert.equal((await call(app, env, '/socials/api/public/threads/shelf', { method: 'POST', body: {} })).status, 405);
});

test('the owner does see private fields', async () => {
  const { app, env } = await seeded();
  const r = await call(app, env, '/socials/api/owner/threads/saves', { owner: true });
  assert.ok(JSON.stringify(r.data).includes(SECRET));
});
