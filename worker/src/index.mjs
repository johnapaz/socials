// Socials Worker: /socials front end, /socials/api/public/* (open), /socials/api/owner/* (Access + JWT).
import { withSecurityHeaders } from './security.mjs';
import { createAuth } from './auth.mjs';
import { PENDING, enrichSaves } from './enrich.mjs';
import { feedStats, listFeed, maybeRefreshToken, refreshFeed } from './feed.mjs';
import { HttpError, errorResponse, json, nowIso, readJson } from './http.mjs';
import { getOwnerSave, listOwnerSaves, listPublicShelf, patchSave, renameTheme } from './saves.mjs';
import { buildToolbox } from './similarity.mjs';
import { applySync, parseSyncPayload, runView, syncStatus } from './sync.mjs';
import { createVoyClient, pushToVoy, supportsLinks, voyConfigured, voyTargets } from './voy.mjs';

const PUBLIC_CACHE = 'public, max-age=60';

function allowedOrigin(request, env, { extension = false } = {}) {
  const origin = request.headers.get('origin');
  if (!origin) return false;
  const own = new URL(request.url).origin;
  const extra = (env.EXTRA_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (origin === own || extra.includes(origin)) return true;
  if (extension && origin.startsWith('chrome-extension://')) {
    const ids = (env.EXTENSION_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    return ids.includes('*') || ids.includes(origin.slice('chrome-extension://'.length));
  }
  return false;
}

function requireWriteOrigin(request, env, options) {
  if (!allowedOrigin(request, env, options)) throw new HttpError(403, 'origin_not_allowed');
}

const idFrom = (value) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(404, 'not_found');
  return n;
};

async function ownerRoute(request, env, ctx, path, deps) {
  const { now } = deps;
  const method = request.method;
  const db = env.DB;
  let m;

  if (path === '/status' && method === 'GET') {
    let links = null;
    if (voyConfigured(env)) {
      try {
        links = await supportsLinks(deps.voyClient(env));
      } catch {
        links = null;
      }
    }
    return json({
      sync: await syncStatus(db),
      configured: { threads: !!env.THREADS_TOKEN, anthropic: !!env.ANTHROPIC_API_KEY, voy: voyConfigured(env) },
      voy: { linkResources: links, appUrl: env.VOY_APP_URL || 'https://voy.ac' },
      feed: await feedStats(db, { now: deps.nowMs }),
    });
  }
  if (path === '/threads/saves' && method === 'GET') {
    const includeRemoved = new URL(request.url).searchParams.get('includeRemoved') === '1';
    return json({ items: await listOwnerSaves(db, { includeRemoved }) });
  }
  if (path === '/threads/saves/sync' && method === 'POST') {
    requireWriteOrigin(request, env, { extension: true });
    const payload = parseSyncPayload(await readJson(request, 16_000_000));
    const summary = await applySync(db, payload, { now });
    if (summary.newIds.length && env.ANTHROPIC_API_KEY) ctx.waitUntil(deps.enrich(env, summary.newIds).catch((e) => console.error('enrich_after_sync', e?.message)));
    return json(summary);
  }
  if (path === '/threads/sync-runs' && method === 'GET') {
    const { results } = await db.prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 20').all();
    return json({ items: results.map(runView) });
  }
  if ((m = /^\/threads\/saves\/(\d+)$/.exec(path)) && method === 'PATCH') {
    requireWriteOrigin(request, env);
    return json(await patchSave(db, idFrom(m[1]), await readJson(request, 20_000), { now }));
  }
  if ((m = /^\/threads\/saves\/(\d+)\/enrich$/.exec(path)) && method === 'POST') {
    requireWriteOrigin(request, env);
    const id = idFrom(m[1]);
    await getOwnerSave(db, id);
    const result = await deps.enrich(env, [id]);
    if (result.skipped) throw new HttpError(503, 'enrichment_not_configured', result.skipped);
    return json({ ...result, save: await getOwnerSave(db, id) });
  }
  if (path === '/threads/enrich' && method === 'POST') {
    requireWriteOrigin(request, env);
    const result = await deps.enrich(env, null);
    if (result.skipped) throw new HttpError(503, 'enrichment_not_configured', result.skipped);
    const nowIso = new Date().toISOString();
    const counts = await db
      .prepare(`SELECT SUM(CASE WHEN ${PENDING} THEN 1 ELSE 0 END) AS remaining, SUM(CASE WHEN s.removed_at IS NULL AND m.enriched_at IS NULL AND m.enrich_retry_at > ? THEN 1 ELSE 0 END) AS later FROM saves s JOIN save_meta m ON m.save_id = s.id`)
      .bind(nowIso, nowIso)
      .first();
    return json({ ...result, remaining: counts?.remaining ?? 0, retryingLater: counts?.later ?? 0 });
  }
  if (path === '/threads/toolbox' && method === 'GET') {
    const saves = await listOwnerSaves(db);
    return json({ items: buildToolbox(saves.map((s) => ({ id: s.id, code: s.code, dupGroup: s.dupGroup, tools: s.meta.tools, links: s.links }))) });
  }
  if (path === '/threads/themes/rename' && method === 'POST') {
    requireWriteOrigin(request, env);
    const { from, to } = await readJson(request, 2_000);
    return json(await renameTheme(db, from, to, { now }));
  }
  if (path === '/voy/targets' && method === 'GET') {
    if (!voyConfigured(env)) return json({ configured: false, spaces: [], efforts: [] });
    const force = new URL(request.url).searchParams.get('force') === '1';
    return json({ configured: true, ...(await voyTargets(env, { client: deps.voyClient(env), force })) });
  }
  if ((m = /^\/threads\/saves\/(\d+)\/voy$/.exec(path)) && method === 'POST') {
    requireWriteOrigin(request, env);
    if (!voyConfigured(env)) throw new HttpError(503, 'voy_not_configured');
    const save = await getOwnerSave(db, idFrom(m[1]));
    const body = await readJson(request, 2_000);
    const result = await pushToVoy(env, save, body, { now, client: deps.voyClient(env) });
    return json({ ...result, save: await getOwnerSave(db, save.id) });
  }
  if (path === '/threads/feed/refresh' && method === 'POST') {
    requireWriteOrigin(request, env);
    await maybeRefreshToken(env, { fetchImpl: deps.fetchImpl });
    return json(await refreshFeed(env, { fetchImpl: deps.fetchImpl }));
  }
  throw new HttpError(404, 'not_found');
}

async function publicRoute(request, env, path, deps) {
  if (request.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
  const params = new URL(request.url).searchParams;
  if (path === '/threads/feed') {
    return json(await listFeed(env.DB, Object.fromEntries(params)), { cache: PUBLIC_CACHE });
  }
  if (path === '/threads/stats') return json(await feedStats(env.DB, { now: deps.nowMs }), { cache: PUBLIC_CACHE });
  if (path === '/threads/shelf') return json({ items: await listPublicShelf(env.DB) }, { cache: PUBLIC_CACHE });
  throw new HttpError(404, 'not_found');
}

export function createHandler(deps = {}) {
  const d = {
    nowMs: () => Date.now(),
    fetchImpl: fetch,
    voyClient: (env) => createVoyClient(env),
    enrich: (env, ids) => enrichSaves(env, ids),
    ...deps,
  };
  d.now = () => nowIso(d.nowMs);

  async function fetchHandler(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === '/socials/api/health') {
        const ok = await env.DB.prepare('SELECT 1 AS ok').first().then(() => true, () => false);
        return json({ ok, version: env.VERSION ?? 'dev', environment: env.ENVIRONMENT ?? 'unknown' }, { status: ok ? 200 : 503 });
      }
      if (path === '/socials/api/me') {
        const auth = createAuth(env, { fetchImpl: d.fetchImpl });
        return json({ owner: await auth.isOwner(request), signInUrl: '/socials/signin', environment: env.ENVIRONMENT ?? 'unknown' });
      }
      if (path.startsWith('/socials/api/owner/')) {
        await createAuth(env, { fetchImpl: d.fetchImpl }).requireOwner(request);
        return await ownerRoute(request, env, ctx, path.slice('/socials/api/owner'.length), d);
      }
      if (path.startsWith('/socials/api/public/')) return await publicRoute(request, env, path.slice('/socials/api/public'.length), d);
      if (path.startsWith('/socials/api/')) throw new HttpError(404, 'not_found');

      // Access protects /socials/signin; reaching the Worker means sign-in succeeded.
      if (path === '/socials/signin') return Response.redirect(new URL('/socials/?signedin=1', url), 302);
      if (path === '/' || path === '/socials') return Response.redirect(new URL('/socials/', url), 302);
      if (!env.ASSETS) throw new HttpError(404, 'not_found');
      let response = await env.ASSETS.fetch(request);
      if (response.status === 404 && path.startsWith('/socials/') && !/\.[a-z0-9]+$/i.test(path)) {
        response = await env.ASSETS.fetch(new Request(new URL('/socials/', url), request));
      }
      return withSecurityHeaders(response);
    } catch (error) {
      return errorResponse(error);
    }
  }

  async function scheduled(_event, env, ctx) {
    const work = (async () => {
      try {
        await maybeRefreshToken(env, { fetchImpl: d.fetchImpl });
        await refreshFeed(env, { fetchImpl: d.fetchImpl });
      } catch (error) {
        console.error('feed_cron', error?.code ?? error?.message);
      }
      try {
        await d.enrich(env, null);
      } catch (error) {
        console.error('enrich_cron', error?.message);
      }
    })();
    ctx.waitUntil(work);
    await work;
  }

  return { fetch: fetchHandler, scheduled };
}

export default createHandler();
