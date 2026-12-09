// John's own Threads posts via the official API. The cron calls refreshFeed hourly.
import { HttpError } from './http.mjs';
import { getSetting, putSetting } from './settings.mjs';

const GRAPH = 'https://graph.threads.net';
const FIELDS = 'id,media_product_type,media_type,media_url,permalink,text,timestamp,shortcode,thumbnail_url,is_quote_post';
const INSIGHT_METRICS = ['views', 'likes', 'replies', 'reposts', 'quotes'];
const REFRESH_AFTER_MS = 7 * 86_400_000;
export const WEEKLY_GOAL = 3;
export const TIME_ZONE = 'America/New_York';

async function sha(text) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(d.slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('');
}

// The token John set once as THREADS_TOKEN, or the newer one the cron stored after refreshing it.
// Setting a new THREADS_TOKEN secret replaces the stored one.
export async function currentToken(env) {
  if (!env.THREADS_TOKEN) return null;
  const seed = await sha(env.THREADS_TOKEN);
  const stored = await getSetting(env.DB, 'threads_token');
  if (stored?.seed === seed && stored.token) return stored;
  const fresh = { token: env.THREADS_TOKEN, seed, refreshedAt: null, expiresAt: null };
  await putSetting(env.DB, 'threads_token', fresh);
  return fresh;
}

async function graph(fetchImpl, path, params) {
  const url = new URL(path, GRAPH);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const response = await fetchImpl(url, { headers: { accept: 'application/json' } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new HttpError(502, 'threads_api_error', body?.error?.message?.slice(0, 200) ?? `HTTP ${response.status}`);
  return body;
}

export async function maybeRefreshToken(env, { fetchImpl = fetch, now = () => Date.now() } = {}) {
  const state = await currentToken(env);
  if (!state) return { refreshed: false, reason: 'no_token' };
  const last = state.refreshedAt ? Date.parse(state.refreshedAt) : 0;
  if (now() - last < REFRESH_AFTER_MS) return { refreshed: false, reason: 'fresh' };
  const body = await graph(fetchImpl, '/refresh_access_token', { grant_type: 'th_refresh_token', access_token: state.token });
  if (!body.access_token) throw new HttpError(502, 'threads_refresh_failed');
  const next = { ...state, token: body.access_token, refreshedAt: new Date(now()).toISOString(), expiresAt: body.expires_in ? new Date(now() + body.expires_in * 1000).toISOString() : null };
  await putSetting(env.DB, 'threads_token', next);
  return { refreshed: true, expiresAt: next.expiresAt };
}

function toRow(item, kind, fetchedAt) {
  return {
    id: String(item.id),
    permalink: item.permalink,
    shortcode: item.shortcode ?? null,
    text: item.text ?? null,
    media_type: item.media_type ?? null,
    media_url: item.media_url ?? null,
    thumbnail_url: item.thumbnail_url ?? null,
    kind,
    is_quote: item.is_quote_post ? 1 : 0,
    posted_at: new Date(item.timestamp).toISOString(),
    fetched_at: fetchedAt,
  };
}

export async function refreshFeed(env, { fetchImpl = fetch, now = () => Date.now(), pages = 2, insightsFor = 25 } = {}) {
  const state = await currentToken(env);
  if (!state) return { ok: false, reason: 'THREADS_TOKEN not set' };
  const fetchedAt = new Date(now()).toISOString();
  const rows = [];
  for (const [kind, path] of [['post', '/v1.0/me/threads'], ['reply', '/v1.0/me/replies']]) {
    let after = null;
    for (let page = 0; page < pages; page++) {
      const body = await graph(fetchImpl, path, { fields: FIELDS, limit: '50', access_token: state.token, ...(after ? { after } : {}) });
      for (const item of body.data ?? []) {
        if (!item.permalink || !item.timestamp) continue;
        // /me/replies includes nothing but replies; /me/threads may include REPOST_FACADE items.
        if (kind === 'post' && item.media_type === 'REPOST_FACADE') continue;
        rows.push(toRow(item, kind, fetchedAt));
      }
      after = body.paging?.cursors?.after;
      if (!after || !body.paging?.next) break;
    }
  }
  const statements = rows.map((r) =>
    env.DB.prepare(
      `INSERT INTO posts (id, permalink, shortcode, text, media_type, media_url, thumbnail_url, kind, is_quote, posted_at, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET text = excluded.text, media_url = excluded.media_url, thumbnail_url = excluded.thumbnail_url,
         permalink = excluded.permalink, fetched_at = excluded.fetched_at`,
    ).bind(r.id, r.permalink, r.shortcode, r.text, r.media_type, r.media_url, r.thumbnail_url, r.kind, r.is_quote, r.posted_at, r.fetched_at),
  );
  for (let i = 0; i < statements.length; i += 80) await env.DB.batch(statements.slice(i, i + 80));

  // Insights for the newest posts only, to stay well inside rate limits.
  const newest = rows.sort((a, b) => b.posted_at.localeCompare(a.posted_at)).slice(0, insightsFor);
  const updates = [];
  for (const row of newest) {
    try {
      const body = await graph(fetchImpl, `/v1.0/${row.id}/insights`, { metric: INSIGHT_METRICS.join(','), access_token: state.token });
      const value = (name) => {
        const metric = (body.data ?? []).find((m) => m.name === name);
        return metric?.total_value?.value ?? metric?.values?.[0]?.value ?? null;
      };
      updates.push(
        env.DB.prepare('UPDATE posts SET views = ?, likes = ?, replies = ?, reposts = ?, quotes = ? WHERE id = ?').bind(value('views'), value('likes'), value('replies'), value('reposts'), value('quotes'), row.id),
      );
    } catch {
      // Insights can be unavailable for some media; keep the post without numbers.
    }
  }
  if (updates.length) await env.DB.batch(updates);
  await putSetting(env.DB, 'feed_refreshed_at', fetchedAt);
  return { ok: true, fetched: rows.length, insights: updates.length };
}

const MEDIA = "('IMAGE', 'VIDEO', 'CAROUSEL_ALBUM')";
const ENGAGEMENT = 'COALESCE(likes, 0) + 2 * COALESCE(replies, 0) + 3 * COALESCE(reposts, 0) + 2 * COALESCE(quotes, 0)';

export async function listFeed(db, { type = 'all', q = '', sort = 'newest', limit = 30, offset = 0 } = {}) {
  const where = [];
  const values = [];
  if (type === 'posts') where.push("kind = 'post'");
  else if (type === 'replies') where.push("kind = 'reply'");
  else if (type === 'media') where.push(`media_type IN ${MEDIA}`);
  const query = String(q ?? '').trim().slice(0, 100);
  if (query) {
    where.push("text LIKE ? ESCAPE '\\'");
    values.push(`%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  }
  const order = sort === 'engaged' ? `${ENGAGEMENT} DESC, posted_at DESC` : 'posted_at DESC';
  const lim = Math.min(Math.max(parseInt(limit, 10) || 30, 1), 50);
  const off = Math.max(parseInt(offset, 10) || 0, 0);
  const sql = `SELECT id, permalink, text, media_type, media_url, thumbnail_url, kind, is_quote, posted_at, likes, replies, reposts, quotes, views
    FROM posts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order} LIMIT ? OFFSET ?`;
  const { results } = await db.prepare(sql).bind(...values, lim + 1, off).all();
  return {
    items: results.slice(0, lim).map((r) => ({
      id: r.id,
      url: r.permalink,
      text: r.text,
      mediaType: r.media_type,
      mediaUrl: r.media_url,
      thumbnailUrl: r.thumbnail_url,
      kind: r.kind,
      isQuote: !!r.is_quote,
      postedAt: r.posted_at,
      stats: { likes: r.likes, replies: r.replies, reposts: r.reposts, quotes: r.quotes, views: r.views },
    })),
    nextOffset: results.length > lim ? off + lim : null,
  };
}

function zonedParts(ms, timeZone) {
  return Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(ms))
      .map((p) => [p.type, p.value]),
  );
}

// The zone's UTC offset (ms, wall clock minus UTC) at a given instant.
function offsetAt(ms, timeZone) {
  const p = zonedParts(ms, timeZone);
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
}

// 00:00 on a local calendar date (month 0-based; day may overflow, as in Date.UTC), as a UTC instant.
// The offset is resolved at that midnight itself, so a daylight-saving change later in the week
// (or earlier, on the day of "now") cannot shift it.
function zonedMidnight(year, month, day, timeZone) {
  const asUtc = Date.UTC(year, month, day);
  let instant = asUtc - offsetAt(asUtc, timeZone);
  const corrected = asUtc - offsetAt(instant, timeZone);
  if (corrected !== instant) instant = corrected;
  return instant;
}

// Local Monday 00:00 of the week containing nowMs, `weeksBack` calendar weeks earlier, as an ISO instant.
export function weekStart(nowMs, timeZone = TIME_ZONE, weeksBack = 0) {
  const p = zonedParts(nowMs, timeZone);
  const dow = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday);
  return new Date(zonedMidnight(+p.year, +p.month - 1, +p.day - dow - 7 * weeksBack, timeZone)).toISOString();
}

export async function feedStats(db, { now = () => Date.now() } = {}) {
  const nowMs = now();
  const weeks = [];
  // Calendar weeks in John's zone, not fixed 7-day spans, so a DST change can't shift a boundary.
  for (let i = 3; i >= 0; i--) {
    const from = weekStart(nowMs, TIME_ZONE, i);
    const to = weekStart(nowMs, TIME_ZONE, i - 1); // the next local Monday (i - 1 = -1: next week)
    const row = await db.prepare("SELECT COUNT(*) AS n FROM posts WHERE kind = 'post' AND posted_at >= ? AND posted_at < ?").bind(from, to).first();
    weeks.push({ weekStart: from, posts: row?.n ?? 0 });
  }
  const totals = await db.prepare("SELECT SUM(CASE WHEN kind = 'post' THEN 1 ELSE 0 END) AS posts, SUM(CASE WHEN kind = 'reply' THEN 1 ELSE 0 END) AS replies FROM posts").first();
  const refreshed = await getSetting(db, 'feed_refreshed_at');
  return { goal: WEEKLY_GOAL, thisWeek: weeks.at(-1).posts, weeks, totals: { posts: totals?.posts ?? 0, replies: totals?.replies ?? 0 }, refreshedAt: refreshed ?? null, timeZone: TIME_ZONE };
}
