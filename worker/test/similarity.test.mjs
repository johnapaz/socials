import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assignDupGroups, jaccard, shingles } from '../src/similarity.mjs';

// The pairwise scan the index replaced: the reference for "same result".
function naive(existing, incoming, threshold = 0.8) {
  const len = (t) => (t ?? '').split(/\s+/).filter(Boolean).length;
  const pool = existing.filter((e) => e.text && len(e.text) >= 8).map((e) => ({ ...e, sh: shingles(e.text) }));
  const result = new Map();
  for (const item of incoming) {
    if (!item.text || len(item.text) < 8) continue;
    const sh = shingles(item.text);
    let best = null;
    for (const c of pool) {
      if (c.code === item.code) continue;
      const score = jaccard(sh, c.sh);
      if (score >= threshold && (!best || score > best.score)) best = { score, c };
    }
    if (best) {
      const group = best.c.group ?? best.c.code;
      result.set(item.code, group);
      if (!best.c.group) result.set(best.c.code, group);
      best.c.group = group;
    }
    pool.push({ code: item.code, text: item.text, group: result.get(item.code) ?? null, sh });
  }
  return result;
}

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const VOCAB = Array.from({ length: 3000 }, (_, i) => `w${i.toString(36)}`);
function post(rand, n) {
  return Array.from({ length: n }, () => VOCAB[Math.floor(rand() * VOCAB.length)]).join(' ');
}
function variant(rand, text, edits) {
  const w = text.split(' ');
  for (let i = 0; i < edits; i++) w[Math.floor(rand() * w.length)] = VOCAB[Math.floor(rand() * VOCAB.length)];
  return w.join(' ');
}

test('indexed duplicate detection gives exactly the pairwise result', () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    const rand = rng(seed);
    const originals = Array.from({ length: 60 }, () => post(rand, 10 + Math.floor(rand() * 60)));
    const all = [];
    for (const [i, text] of originals.entries()) {
      all.push({ code: `o${i}`, text });
      // 0–3 near copies with 0–3 word edits: some cross 0.8, some do not.
      for (let k = Math.floor(rand() * 4); k > 0; k--) all.push({ code: `o${i}v${k}`, text: variant(rand, text, Math.floor(rand() * 4)) });
    }
    all.push({ code: 'short', text: 'too short to compare' });
    // Shuffle, then split into stored and incoming.
    for (let i = all.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [all[i], all[j]] = [all[j], all[i]];
    }
    const cut = Math.floor(all.length / 2);
    const existing = all.slice(0, cut).map((e, i) => ({ ...e, group: i % 7 === 0 ? `g${i}` : null }));
    const incoming = all.slice(cut);
    const expected = naive(existing.map((e) => ({ ...e })), incoming);
    const actual = assignDupGroups(existing.map((e) => ({ ...e })), incoming);
    assert.deepEqual([...actual].sort(), [...expected].sort(), `seed ${seed}`);
    assert.ok(expected.size > 10, 'the data has real duplicates to find');
  }
});

test('a large first import stays well inside a Worker request budget', () => {
  const rand = rng(42);
  const incoming = Array.from({ length: 3000 }, (_, i) => ({ code: `p${i}`, text: post(rand, 400) }));
  // A few true duplicates so the matching path runs too.
  for (let i = 0; i < 20; i++) incoming.push({ code: `d${i}`, text: variant(rand, incoming[i * 7].text, 2) });
  const started = performance.now();
  const groups = assignDupGroups([], incoming);
  const ms = performance.now() - started;
  assert.equal(groups.size, 40, 'each copy and its original share a group');
  // The pairwise scan took about 10 s for 1,000 such posts; 3,000 would take about 90 s.
  assert.ok(ms < 3000, `3,020 posts of 400 words took ${Math.round(ms)} ms`);
});
