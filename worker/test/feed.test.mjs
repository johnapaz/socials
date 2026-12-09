import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currentToken, feedStats, maybeRefreshToken, refreshFeed, weekStart } from '../src/feed.mjs';
import { call, makeApp, makeEnv } from './helpers.mjs';

function fakeGraph({ posts = [], replies = [], refreshTo = 'token-2' } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    const u = new URL(url);
    calls.push(u);
    const ok = (body) => new Response(JSON.stringify(body), { status: 200 });
    if (u.pathname === '/refresh_access_token') return ok({ access_token: refreshTo, token_type: 'bearer', expires_in: 5_184_000 });
    if (u.pathname === '/v1.0/me/threads') return ok({ data: posts, paging: {} });
    if (u.pathname === '/v1.0/me/replies') return ok({ data: replies, paging: {} });
    if (u.pathname.endsWith('/insights')) {
      return ok({ data: [{ name: 'views', values: [{ value: 100 }] }, { name: 'likes', total_value: { value: 7 } }, { name: 'replies', values: [{ value: 2 }] }, { name: 'reposts', values: [{ value: 1 }] }, { name: 'quotes', values: [{ value: 0 }] }] });
    }
    return new Response('{}', { status: 404 });
  };
  return { fetchImpl, calls };
}

const post = (id, ts, extra = {}) => ({ id, permalink: `https://www.threads.com/@john/post/P${id}xxxx`, text: `post ${id}`, timestamp: ts, media_type: 'TEXT_POST', ...extra });

test('week boundaries resolve the offset at that Monday, across daylight-saving changes', () => {
  // US DST starts Sunday 2026-03-08; the Monday before is still EST (UTC-5).
  assert.equal(weekStart(Date.parse('2026-03-08T16:00:00Z')), '2026-03-02T05:00:00.000Z');
  assert.equal(weekStart(Date.parse('2026-03-10T12:00:00Z')), '2026-03-09T04:00:00.000Z'); // EDT
  // DST ends Sunday 2026-11-01; that week's Monday was EDT (UTC-4), the next one EST.
  assert.equal(weekStart(Date.parse('2026-11-01T12:00:00Z')), '2026-10-26T04:00:00.000Z');
  assert.equal(weekStart(Date.parse('2026-11-03T12:00:00Z')), '2026-11-02T05:00:00.000Z');
  // Calendar weeks back, not fixed 7-day spans.
  const wed = Date.parse('2026-03-18T15:00:00Z');
  assert.deepEqual([3, 2, 1, 0, -1].map((i) => weekStart(wed, 'America/New_York', i)), [
    '2026-02-23T05:00:00.000Z',
    '2026-03-02T05:00:00.000Z',
    '2026-03-09T04:00:00.000Z',
    '2026-03-16T04:00:00.000Z',
    '2026-03-23T04:00:00.000Z',
  ]);
  // Zones east of UTC and with half-hour offsets.
  assert.equal(weekStart(Date.parse('2026-12-09T12:00:00Z'), 'Asia/Kolkata'), '2026-12-06T18:30:00.000Z');
  assert.equal(weekStart(Date.parse('2026-04-08T12:00:00Z'), 'Australia/Sydney'), '2026-04-05T14:00:00.000Z'); // AEDT→AEST on Sun 5 Apr
});

test('weekStart is Monday midnight in New York', () => {
  assert.equal(weekStart(Date.parse('2026-12-09T15:00:00Z')), '2026-12-07T05:00:00.000Z'); // Wed → Mon (EST)
  assert.equal(weekStart(Date.parse('2026-12-07T04:30:00Z')), '2026-11-30T05:00:00.000Z'); // Sun 23:30 EST
  assert.equal(weekStart(Date.parse('2026-07-08T12:00:00Z')), '2026-07-06T04:00:00.000Z'); // EDT
});

test('refreshFeed stores posts and replies, skips reposts, and records insights', async () => {
  const env = makeEnv({ THREADS_TOKEN: 'token-1' });
  const { fetchImpl } = fakeGraph({
    posts: [post('1', '2026-12-08T14:00:00+0000'), post('2', '2026-12-01T14:00:00+0000', { media_type: 'IMAGE', media_url: 'https://cdn.example/i.jpg' }), post('9', '2026-12-08T15:00:00+0000', { media_type: 'REPOST_FACADE' })],
    replies: [post('3', '2026-12-08T16:00:00+0000')],
  });
  const result = await refreshFeed(env, { fetchImpl });
  assert.deepEqual(result, { ok: true, fetched: 3, insights: 3 });
  const app = makeApp();
  const feed = (await call(app, env, '/api/socials/public/threads/feed')).data.items;
  assert.deepEqual(feed.map((p) => p.id), ['3', '1', '2']);
  assert.equal(feed[0].kind, 'reply');
  assert.equal(feed[1].stats.likes, 7);
  assert.deepEqual((await call(app, env, '/api/socials/public/threads/feed?type=posts')).data.items.map((p) => p.id), ['1', '2']);
  assert.deepEqual((await call(app, env, '/api/socials/public/threads/feed?type=media')).data.items.map((p) => p.id), ['2']);
  assert.deepEqual((await call(app, env, '/api/socials/public/threads/feed?q=post%203')).data.items.map((p) => p.id), ['3']);
  const stats = (await call(app, env, '/api/socials/public/threads/stats')).data;
  assert.equal(stats.goal, 3);
  assert.equal(stats.thisWeek, 1, 'only posts (not replies) this week count toward the goal');
  assert.equal(stats.weeks.length, 4);
});

test('the token is refreshed weekly and a new secret replaces the stored token', async () => {
  const env = makeEnv({ THREADS_TOKEN: 'token-1' });
  const { fetchImpl, calls } = fakeGraph();
  let t = Date.parse('2026-12-09T00:00:00Z');
  const r1 = await maybeRefreshToken(env, { fetchImpl, now: () => t });
  assert.equal(r1.refreshed, true);
  assert.equal((await currentToken(env)).token, 'token-2');
  t += 86_400_000;
  assert.equal((await maybeRefreshToken(env, { fetchImpl, now: () => t })).refreshed, false);
  assert.equal(calls.length, 1);
  env.THREADS_TOKEN = 'token-from-john';
  assert.equal((await currentToken(env)).token, 'token-from-john');
});

test('no token means no feed calls', async () => {
  const env = makeEnv();
  assert.deepEqual(await refreshFeed(env, { fetchImpl: () => assert.fail('no fetch') }), { ok: false, reason: 'THREADS_TOKEN not set' });
});

test('feedStats counts posts in local calendar weeks across a DST change', async () => {
  const env = makeEnv();
  const insert = (id, at) => env.DB.prepare("INSERT INTO posts (id, permalink, shortcode, text, media_type, kind, is_quote, posted_at, fetched_at) VALUES (?, ?, ?, 'synthetic', 'TEXT_POST', 'post', 0, ?, ?)").bind(id, `https://www.threads.com/@x/post/${id}`, id, at, at).run();
  await insert('p1', '2026-03-08T23:30:00Z'); // Sunday 19:30 EDT: the week of 2 March
  await insert('p2', '2026-03-09T04:30:00Z'); // Monday 00:30 EDT: the week of 9 March
  const stats = await feedStats(env.DB, { now: () => Date.parse('2026-03-11T15:00:00Z') });
  assert.deepEqual(stats.weeks.map((w) => [w.weekStart, w.posts]), [
    ['2026-02-16T05:00:00.000Z', 0],
    ['2026-02-23T05:00:00.000Z', 0],
    ['2026-03-02T05:00:00.000Z', 1],
    ['2026-03-09T04:00:00.000Z', 1],
  ]);
  assert.equal(stats.thisWeek, 1);
});
