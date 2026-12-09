import assert from 'node:assert/strict';
import { test } from 'node:test';
import { call, item, makeApp, makeEnv, sync } from './helpers.mjs';

async function one() {
  const app = makeApp();
  const env = makeEnv();
  await sync(app, env, [item({ code: 'PatchMe01' }), item({ code: 'PatchMe02' })]);
  const list = (await call(app, env, '/api/socials/owner/threads/saves', { owner: true })).data.items;
  const patch = (id, body, options = {}) => call(app, env, `/api/socials/owner/threads/saves/${id}`, { method: 'PATCH', owner: true, body, ...options });
  return { app, env, list, patch };
}

test('status, snooze, notes and visibility', async () => {
  const { app, list, patch } = await one();
  const id = list[0].id;
  let r = await patch(id, { status: 'to-try', snoozeDays: 3 });
  assert.equal(r.status, 200);
  assert.equal(r.data.meta.status, 'to-try');
  assert.equal(r.data.meta.statusChangedAt, '2026-12-09T15:00:00.000Z');
  assert.equal(r.data.meta.snoozeUntil, '2026-12-12T15:00:00.000Z');
  app.clock.advance(1000);
  r = await patch(id, { status: 'done' });
  assert.equal(r.data.meta.snoozeUntil, null, 'a status change clears snooze');
  r = await patch(id, { privateNote: '  Try on Sunday  ', publicNote: '', isPublic: true });
  assert.equal(r.data.meta.privateNote, 'Try on Sunday');
  assert.equal(r.data.meta.publicNote, null);
  assert.equal(r.data.meta.isPublic, true);
});

test('invalid patches and foreign origins are refused', async () => {
  const { list, patch } = await one();
  const id = list[0].id;
  assert.equal((await patch(id, { status: 'archived' })).status, 400);
  assert.equal((await patch(id, { snoozeDays: 2 })).status, 400);
  assert.equal((await patch(id, { isPublic: 'yes' })).status, 400);
  assert.equal((await patch(id, { privateNote: 5 })).status, 400);
  assert.equal((await patch(id, {})).status, 400);
  assert.equal((await patch(999, { status: 'done' })).status, 404);
  assert.equal((await patch(id, { status: 'done' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await patch(id, { status: 'done' }, { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' })).status, 403, 'the extension may only sync');
});

test('theme rename merges across saves', async () => {
  const { app, env, list, patch } = await one();
  await patch(list[0].id, { themes: ['Design', 'ux'] });
  await patch(list[1].id, { themes: ['design tools', 'ux'] });
  const r = await call(app, env, '/api/socials/owner/threads/themes/rename', { method: 'POST', owner: true, body: { from: 'design', to: 'design tools' } });
  assert.equal(r.data.changed, 1);
  const after = (await call(app, env, '/api/socials/owner/threads/saves', { owner: true })).data.items;
  assert.deepEqual(after.find((s) => s.id === list[0].id).meta.themes, ['design tools', 'ux']);
});

test('health, me and static routing', async () => {
  const { app, env } = await one();
  const health = await call(app, env, '/api/socials/health');
  assert.deepEqual(health.data, { ok: true, version: 'dev', environment: 'test' });
  assert.equal((await call(app, env, '/api/socials/me')).data.owner, false);
  assert.equal((await call(app, env, '/api/socials/me', { owner: true })).data.owner, true);
  const root = await app.handler.fetch(new Request('http://localhost:8787/threads'), env, { waitUntil() {} });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), 'http://localhost:8787/threads/');
  const signin = await app.handler.fetch(new Request('http://localhost:8787/threads/signin'), env, { waitUntil() {} });
  assert.equal(signin.headers.get('location'), 'http://localhost:8787/threads/?signedin=1');
  assert.equal((await call(app, env, '/api/socials/nope')).status, 404);
});
