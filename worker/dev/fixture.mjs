// Synthetic data for the local dev server and browser tests. Invented handles and text only.
import { applySync, parseSyncPayload } from '../src/sync.mjs';
import { enrichSaves } from '../src/enrich.mjs';
import { patchSave } from '../src/saves.mjs';
import { putSetting } from '../src/settings.mjs';
import { fakeModel, FAKE_SPACES } from './fakes.mjs';

const DAY = 86_400_000;

const SAVES = [
  ['paletteperson', 'A palette generator that checks color contrast for every pair. Try it on your next design https://contrast.example.dev', 'link'],
  ['typenerd', 'Variable font tricks: one file, every weight, smaller pages. Typography matters.', 'image'],
  ['novelnotes', 'Writing tip: draft the scene out of order, then stitch. The manuscript forgives you.', 'text'],
  ['novelnotes', 'Writing tip: draft every scene out of order, then stitch them. The manuscript forgives you.', 'text'],
  ['cssweekly', 'Container queries finally make card components honest. CSS that adapts to its box.', 'carousel'],
  ['cssweekly', 'The dialog element with closedby any: no more custom modal JavaScript in the browser.', 'video'],
  ['promptsmith', 'A prompt pattern for agents: state the goal, the constraints, then the stop condition. Claude follows it well.', 'text'],
  ['toolhunter', 'Best repo for icon sets this year https://github.com/example/iconkit and the docs https://iconkit.example.dev', 'link'],
  ['toolhunter', 'Another look at iconkit https://github.com/example/iconkit with a figma plugin', 'link'],
  ['focusfox', 'A weekly routine: plan Sunday, block the calendar, protect two deep focus mornings.', 'text'],
  ['focusfox', 'Habit tracking without guilt: count streaks of weeks, not days.', 'image'],
  ['webplat', 'HTML popover plus anchor positioning replaces a whole tooltip library.', 'text'],
  ['scenecraft', 'Every scene needs a turn. If nothing changes, cut it or merge it.', 'text'],
  ['aibuilder', 'Small models for classification, big models for judgment. Your AI bill will thank you.', 'text'],
  ['colorlab', 'Dark mode palettes: lighten the accent, never just invert. https://colorlab.example.dev/dark', 'link'],
  ['miscposter', 'Sunset over the bay tonight was unreal.', 'image'],
];

const POSTS = [
  ['Shipped a tiny tool for writers today. Drafts, scenes, and nothing else.', 'TEXT_POST', 'post', 1, 140, 12, 4, 1, 2400],
  ['What is the one browser feature you wish you had learned earlier?', 'TEXT_POST', 'post', 2, 88, 40, 2, 0, 1900],
  ['Studio light this morning.', 'IMAGE', 'post', 3, 210, 9, 6, 2, 3100],
  ['Agreed, container queries changed how I build cards.', 'TEXT_POST', 'reply', 3, 12, 1, 0, 0, 300],
  ['New post on johnapaz.com about the canyon palette.', 'TEXT_POST', 'post', 6, 64, 5, 3, 0, 1200],
  ['Three posts a week is the goal. Here is number three.', 'TEXT_POST', 'post', 9, 51, 6, 1, 0, 900],
  ['A carousel of sketches from the notebook.', 'CAROUSEL_ALBUM', 'post', 12, 95, 7, 2, 1, 1500],
  ['Thanks! The palette came from a desert trip.', 'TEXT_POST', 'reply', 13, 8, 0, 0, 0, 150],
  ['Short clip from the talk.', 'VIDEO', 'post', 18, 130, 14, 5, 3, 4200],
  ['Writing in public is scary and good.', 'TEXT_POST', 'post', 24, 77, 11, 2, 0, 1700],
];

export async function seed(env, { nowMs = Date.now() } = {}) {
  const now = () => new Date(nowMs).toISOString();
  const items = SAVES.map(([handle, text, mediaKind], i) => {
    const code = `Fx${String(i + 1).padStart(4, '0')}${'abcdefgh'[i % 8]}`;
    return {
      url: `https://www.threads.com/@${handle}/post/${code}`,
      postedAt: new Date(nowMs - (i * 2 + 1) * DAY).toISOString(),
      text,
      mediaKind,
      links: [...text.matchAll(/https?:\/\/\S+/g)].map((m) => m[0]),
    };
  });
  await applySync(env.DB, parseSyncPayload({ mode: 'full', trigger: 'button', complete: true, items }), { now, source: 'fixture' });
  await enrichSaves(env, null, { model: fakeModel(), now, limit: 100, targets: { spaces: FAKE_SPACES } });
  const ids = (await env.DB.prepare('SELECT id FROM saves ORDER BY id').all()).results.map((r) => r.id);
  const patches = [
    [0, { status: 'to-try', isPublic: true, publicNote: 'The contrast checker I keep coming back to.' }],
    [1, { status: 'doing' }],
    [4, { status: 'learned', isPublic: true }],
    [6, { status: 'done', privateNote: 'Used this for the Voy assistant prompt.' }],
    [9, { status: 'let-go' }],
    [11, { status: 'to-try', isPublic: true, publicNote: 'Popover + anchor: worth a weekend.' }],
  ];
  for (const [i, patch] of patches) if (ids[i]) await patchSave(env.DB, ids[i], patch, { now });
  // Make the first save look stale for the "oldest untouched" tile.
  await env.DB.prepare('UPDATE saves SET first_seen_at = ? WHERE id = ?').bind(new Date(nowMs - 40 * DAY).toISOString(), ids.at(-2)).run();

  const insert = env.DB.prepare(
    `INSERT INTO posts (id, permalink, shortcode, text, media_type, media_url, thumbnail_url, kind, is_quote, posted_at, likes, replies, reposts, quotes, views, fetched_at)
     VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
  );
  await env.DB.batch(
    POSTS.map(([text, media, kind, daysAgo, likes, replies, reposts, quotes, views], i) => {
      const code = `Jp${String(i + 1).padStart(4, '0')}x`;
      return insert.bind(`1790000000${i}`, `https://www.threads.com/@johnapaz/post/${code}`, code, text, media, kind, new Date(nowMs - daysAgo * DAY + 3_600_000).toISOString(), likes, replies, reposts, quotes, views, now());
    }),
  );
  await putSetting(env.DB, 'feed_refreshed_at', now());
  return { saves: ids.length, posts: POSTS.length };
}
