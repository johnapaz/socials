// The extension's service worker under a fake chrome API and a controllable clock: the sync lock
// and the full-sync limit, which a real browser test could only reach by waiting half an hour.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';

const BACKGROUND = new URL('../../extension/background.js', import.meta.url);
let loads = 0;

async function loadWorker() {
  let clock = Date.parse('2026-12-09T08:00:00Z');
  const area = () => {
    const data = new Map();
    return {
      data,
      async get(keys) {
        const list = typeof keys === 'string' ? [keys] : keys;
        return Object.fromEntries(list.filter((k) => data.has(k)).map((k) => [k, structuredClone(data.get(k))]));
      },
      async set(obj) {
        for (const [k, v] of Object.entries(obj)) data.set(k, structuredClone(v));
      },
      async remove(key) {
        data.delete(key);
      },
    };
  };
  let listener;
  const posts = [];
  globalThis.chrome = {
    storage: { session: area(), local: area() },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    tabs: {
      query: async () => [],
      create: async () => ({ id: 99 }),
      remove: async () => {},
      update: async () => {},
      sendMessage: async () => {
        throw new Error('no such tab');
      },
      onRemoved: { addListener: () => {} },
    },
    runtime: { onMessage: { addListener: (fn) => (listener = fn) } },
  };
  globalThis.fetch = async (url, init) => {
    posts.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ runId: posts.length, new: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const realNow = Date.now;
  Date.now = () => clock;
  // A fresh module per test (the file has no imports, so a data: URL loads it as the browser would).
  const source = await readFile(BACKGROUND, 'utf8');
  await import(`data:text/javascript,${encodeURIComponent(`${source}\n// load ${++loads}`)}`);
  const send = (tabId, message) =>
    new Promise((resolve) => listener(message, { tab: { id: tabId, url: 'https://www.threads.com/saved#sync' } }, resolve));
  return {
    send,
    posts,
    advance: (ms) => (clock += ms),
    restore: () => (Date.now = realNow),
  };
}

const MIN = 60_000;

test('a long full harvest that keeps reporting progress keeps the sync lock', async () => {
  const w = await loadWorker();
  try {
    assert.equal((await w.send(7, { type: 'may-harvest', mode: 'full' })).ok, true);
    // 800 rounds of 2.5 s or more can pass 30 minutes; progress arrives every few seconds.
    for (let t = 0; t < 31; t += 1) {
      w.advance(MIN);
      await w.send(7, { type: 'progress', found: 100 + t });
    }
    const second = await w.send(8, { type: 'may-harvest', mode: 'full' });
    assert.equal(second.ok, false, 'no second full harvest while the first is still working');
    assert.equal(second.reason, 'another sync is running');
    // The first run finishes and is accepted.
    const done = await w.send(7, { type: 'harvest', mode: 'full', complete: true, items: [{ url: 'https://www.threads.com/@a/post/ABCDE' }] });
    assert.equal(done.status, 200);
    assert.equal(w.posts.length, 1);
  } finally {
    w.restore();
  }
});

test('a harvesting tab that goes silent loses the lock and can no longer upload a full harvest', async () => {
  const w = await loadWorker();
  try {
    assert.equal((await w.send(7, { type: 'may-harvest', mode: 'full' })).ok, true);
    await w.send(7, { type: 'progress', found: 10 });
    w.advance(11 * MIN); // silent past the lease (and past the 10-minute full-sync limit)
    assert.equal((await w.send(8, { type: 'may-harvest', mode: 'full' })).ok, true, 'a new run may start');
    const stale = await w.send(7, { type: 'harvest', mode: 'full', complete: true, items: [{ url: 'https://www.threads.com/@a/post/ABCDE' }] });
    assert.equal(stale.status, 409, 'the stale tab is refused');
    assert.equal(w.posts.length, 0, 'and nothing it found was sent to the site');
  } finally {
    w.restore();
  }
});

test('two tabs asking at the same moment: only one full harvest is allowed', async () => {
  const w = await loadWorker();
  try {
    const answers = await Promise.all([w.send(7, { type: 'may-harvest', mode: 'full' }), w.send(8, { type: 'may-harvest', mode: 'full' })]);
    assert.deepEqual(answers.map((a) => a.ok).sort(), [false, true]);
  } finally {
    w.restore();
  }
});

test('a late progress report never revives a lock the finished harvest released', async () => {
  const w = await loadWorker();
  try {
    assert.equal((await w.send(7, { type: 'may-harvest', mode: 'full' })).ok, true);
    const done = w.send(7, { type: 'harvest', mode: 'full', complete: true, items: [{ url: 'https://www.threads.com/@a/post/ABCDE' }] });
    const late = w.send(7, { type: 'progress', found: 1 });
    await Promise.all([done, late]);
    w.advance(11 * 60_000);
    assert.equal((await w.send(8, { type: 'may-harvest', mode: 'full' })).ok, true, 'no stale lock left behind');
  } finally {
    w.restore();
  }
});
