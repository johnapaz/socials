import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VOY_ACTION_LEASE_MS, createVoyClient } from '../src/voy.mjs';
import { FAKE_SPACES, fakeVoy } from '../dev/fakes.mjs';
import { call, item, makeApp, makeEnv, sync } from './helpers.mjs';

const SPACE = '11111111-1111-4111-8111-111111111111';
const EFFORT = '22222222-2222-4222-8222-222222222222';

async function setup(voyOptions) {
  const voy = fakeVoy(voyOptions);
  const env = makeEnv({ VOY_ASSISTANT_KEY: 'voy-key', VOY_TOOLS_URL: 'https://assist.voy.test/v1/tools' });
  const app = makeApp({ voyClient: (e) => createVoyClient(e, { fetchImpl: voy.fetchImpl }) });
  await sync(app, env, [item({ code: 'VoyPost01', handle: 'designer' })]);
  const save = (await call(app, env, '/socials/api/owner/threads/saves', { owner: true })).data.items[0];
  await call(app, env, `/socials/api/owner/threads/saves/${save.id}`, { method: 'PATCH', owner: true, body: { nextStep: 'Try the palette tool on the WriMo docs header', gist: 'A palette generator for accessible color pairs' } });
  const push = (body) => call(app, env, `/socials/api/owner/threads/saves/${save.id}/voy`, { method: 'POST', owner: true, body });
  return { voy, env, app, save, push };
}

test('Make it a task creates one work item and links the post; repeating does not duplicate', async () => {
  const { voy, push } = await setup();
  const r1 = await push({ kind: 'voy_task', spaceId: SPACE, effortId: EFFORT });
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  assert.equal(r1.data.voyId, 'w1');
  assert.equal(voy.state.workItems.length, 1);
  assert.equal(voy.state.workItems[0].name, 'Try the palette tool on the WriMo docs header');
  assert.equal(voy.state.resources[0].source.url, 'https://www.threads.com/@designer/post/VoyPost01');
  assert.equal(r1.data.save.actions[0].state, 'done');
  const r2 = await push({ kind: 'voy_task', spaceId: SPACE, effortId: EFFORT });
  assert.equal(r2.data.already, true);
  assert.equal(voy.state.workItems.length, 1);
});

test('a crash after Voy committed is recovered without a duplicate task', async () => {
  const { voy, env, app, push, save } = await setup();
  await push({ kind: 'voy_task', spaceId: SPACE });
  // Simulate our row never recording success: the request died holding its claim.
  const crashedAt = new Date(app.clock.now() - 30_000).toISOString();
  await env.DB.prepare("UPDATE actions SET state = 'pending', voy_id = NULL, claim = 'dead', updated_at = ? WHERE save_id = ?").bind(crashedAt, save.id).run();
  const held = await push({ kind: 'voy_task', spaceId: SPACE });
  assert.equal(held.status, 409, 'a recent claim still holds the card');
  assert.equal(held.data.error, 'voy_action_in_progress');
  // Once the lease runs out the claim is taken over, and Voy's dedupe stops a second task.
  const expired = new Date(app.clock.now() - VOY_ACTION_LEASE_MS - 1000).toISOString();
  await env.DB.prepare('UPDATE actions SET updated_at = ? WHERE save_id = ?').bind(expired, save.id).run();
  const r = await push({ kind: 'voy_task', spaceId: SPACE });
  assert.equal(r.status, 200);
  assert.equal(r.data.voyId, 'w1');
  assert.equal(voy.state.workItems.length, 1);
});

test('two tabs sending one card at once: one send wins, the other is refused, and the record matches Voy', async () => {
  const OTHER = FAKE_SPACES[1].id;
  const { voy, env, push, save } = await setup({ spaces: FAKE_SPACES.slice(0, 2) });
  const [a, b] = await Promise.all([push({ kind: 'voy_task', spaceId: SPACE }), push({ kind: 'voy_task', spaceId: OTHER })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409], JSON.stringify([a.data, b.data]));
  const refused = a.status === 409 ? a : b;
  assert.equal(refused.data.error, 'voy_action_in_progress');
  assert.equal(voy.state.workItems.length, 1, 'only one task reaches Voy');
  const row = await env.DB.prepare("SELECT state, voy_id, voy_space_id, claim FROM actions WHERE save_id = ? AND kind = 'voy_task'").bind(save.id).first();
  const task = voy.state.workItems[0];
  assert.equal(row.state, 'done');
  assert.equal(row.voy_id, task.id);
  assert.equal(row.voy_space_id, task.spaceId, 'stored target is where the task was created');
  assert.equal(row.claim, null);
});

test('Add as resource links the post; a revision conflict is retried once', async () => {
  const { voy, push } = await setup({ conflictOnce: true });
  const r = await push({ kind: 'voy_resource', spaceId: SPACE });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(voy.state.associations.length, 1);
  assert.equal(voy.applied[0].provider, 'threads');
  assert.equal((await push({ kind: 'voy_resource', spaceId: SPACE })).data.already, true);
});

test('without Voy link support: resource is refused clearly, task still succeeds with a note', async () => {
  const { voy, push } = await setup({ links: false });
  const r = await push({ kind: 'voy_resource', spaceId: SPACE });
  assert.equal(r.status, 501);
  assert.equal(r.data.error, 'voy_links_unsupported');
  const t = await push({ kind: 'voy_task', spaceId: SPACE });
  assert.equal(t.status, 200);
  assert.match(t.data.note, /cannot store links/);
  assert.equal(voy.state.workItems.length, 1);
});

test('unknown targets and bad kinds are rejected; status reports link support', async () => {
  const { app, env, push } = await setup();
  assert.equal((await push({ kind: 'voy_task', spaceId: '99999999-9999-4999-8999-999999999999' })).status, 400);
  assert.equal((await push({ kind: 'voy_task', spaceId: SPACE, effortId: '99999999-9999-4999-8999-999999999999' })).status, 400);
  assert.equal((await push({ kind: 'tweet', spaceId: SPACE })).status, 400);
  const targets = (await call(app, env, '/socials/api/owner/voy/targets', { owner: true })).data;
  assert.equal(targets.spaces[0].name, 'WriMo');
  const status = (await call(app, env, '/socials/api/owner/status', { owner: true })).data;
  assert.equal(status.voy.linkResources, true);
  assert.equal(status.configured.voy, true);
});
