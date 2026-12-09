// Voy actions through Voy's supported assistant tools API (POST <VOY_TOOLS_URL>/<tool>, Bearer key John
// created in Voy with a passkey). See ADR 0001 "Voy actions".
import { HttpError } from './http.mjs';
import { getSetting, putSetting } from './settings.mjs';

const TARGETS_TTL_MS = 30 * 60 * 1000;
export const LINK_COMMAND = 'associateLink';

export function voyConfigured(env) {
  return !!env.VOY_ASSISTANT_KEY;
}

export function createVoyClient(env, { fetchImpl = fetch } = {}) {
  const base = (env.VOY_TOOLS_URL || 'https://assist.voy.ac/v1/tools').replace(/\/$/, '');
  async function call(tool, args = {}) {
    if (!env.VOY_ASSISTANT_KEY) throw new HttpError(503, 'voy_not_configured');
    const response = await fetchImpl(`${base}/${encodeURIComponent(tool)}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.VOY_ASSISTANT_KEY}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(args),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const code = body?.code ?? (response.status === 401 ? 'voy_unauthorized' : 'voy_error');
      const error = new HttpError(response.status === 409 ? 409 : 502, code, body?.detail ?? body?.message ?? `Voy answered ${response.status}`);
      error.voyCode = code;
      throw error;
    }
    return body;
  }
  return { call, portfolio: () => call('get_portfolio', {}), apply: (expectedRevision, command) => call('apply_command', { expectedRevision, command }), listTools: async () => {
    const response = await fetchImpl(base, { headers: { authorization: `Bearer ${env.VOY_ASSISTANT_KEY}`, accept: 'application/json' } });
    if (!response.ok) throw new HttpError(502, 'voy_error');
    return (await response.json()).tools ?? [];
  } };
}

export function targetsFrom(portfolio) {
  const live = (x) => !['archived', 'completed'].includes(x.lifecycle);
  return {
    revision: portfolio.revision,
    spaces: (portfolio.spaces ?? []).filter(live).map((s) => ({ id: s.id, name: s.name, hue: s.hue ?? null })),
    efforts: (portfolio.efforts ?? []).filter(live).map((e) => ({ id: e.id, name: e.name, spaceId: e.spaceId, parentId: e.parentId ?? null })),
  };
}

// Spaces and Efforts for pickers and enrichment, cached in D1. Returns null when Voy isn't configured.
export async function voyTargets(env, { client = createVoyClient(env), force = false, now = () => Date.now() } = {}) {
  if (!voyConfigured(env)) return null;
  const cached = await getSetting(env.DB, 'voy_targets');
  if (!force && cached && now() - Date.parse(cached.fetchedAt) < TARGETS_TTL_MS) return cached;
  try {
    const targets = { ...targetsFrom(await client.portfolio()), fetchedAt: new Date(now()).toISOString() };
    await putSetting(env.DB, 'voy_targets', targets);
    return targets;
  } catch (error) {
    if (cached) return { ...cached, stale: true };
    throw error;
  }
}

// Does this Voy server accept the link-resource command? (Added by a Voy PR; see ADR 0001.)
export async function supportsLinks(client) {
  const tools = await client.listTools();
  const apply = tools.find((t) => t.name === 'apply_command');
  return JSON.stringify(apply?.inputSchema ?? {}).includes(LINK_COMMAND) || (apply?.description ?? '').includes(LINK_COMMAND);
}

const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function taskName(save) {
  const base = (save.meta.nextStep || save.meta.gist || `Look at @${save.handle}'s Threads post`).trim();
  return base.length <= 160 ? base : `${base.slice(0, 157).trimEnd()}…`;
}

export function resourceName(save) {
  const base = (save.meta.gist || `Threads post by @${save.handle}`).trim();
  return base.length <= 160 ? base : `${base.slice(0, 157).trimEnd()}…`;
}

// Applies a command, re-reading and retrying once on a revision conflict.
async function applyWithRetry(client, buildCommand) {
  let portfolio = await client.portfolio();
  for (let attempt = 0; attempt < 2; attempt++) {
    const command = buildCommand(portfolio);
    if (!command) return { skipped: true, portfolio };
    try {
      return { result: await client.apply(portfolio.revision, command), portfolio };
    } catch (error) {
      if (error.voyCode !== 'revision_conflict' || attempt === 1) throw error;
      portfolio = await client.portfolio();
    }
  }
  throw new HttpError(502, 'voy_error');
}

function createdId(result, collection) {
  return result?.created?.find((c) => c.collection === collection)?.id ?? null;
}

function checkTarget(portfolio, spaceId, effortId) {
  if (!portfolio.spaces?.some((s) => s.id === spaceId)) throw new HttpError(400, 'unknown_space');
  if (effortId && !portfolio.efforts?.some((e) => e.id === effortId && e.spaceId === spaceId)) throw new HttpError(400, 'unknown_effort');
}

// Links the post to the Space/Effort as a resource. Voy dedupes resources by canonical source and refuses a
// duplicate association, which we treat as success.
async function linkPost(client, save, spaceId, effortId) {
  try {
    const { result, portfolio, skipped } = await applyWithRetry(client, (p) => {
      checkTarget(p, spaceId, effortId);
      const existing = (p.resources ?? []).find((r) => r.source?.url === save.url);
      if (existing && (p.associations ?? []).some((a) => a.resourceId === existing.id && a.spaceId === spaceId && (a.effortId ?? null) === (effortId ?? null))) return null;
      return { type: LINK_COMMAND, spaceId, url: save.url, name: resourceName(save), provider: 'threads', ...(effortId ? { effortId } : {}) };
    });
    const resource = (skipped ? portfolio : await client.portfolio()).resources?.find((r) => r.source?.url === save.url);
    return resource?.id ?? createdId(result, 'resources');
  } catch (error) {
    if (error.voyCode === 'duplicate') return (await client.portfolio()).resources?.find((r) => r.source?.url === save.url)?.id ?? null;
    if (error.voyCode === 'invalid_command' && /associateLink|not allowed|command type/i.test(error.detail ?? error.message)) {
      throw new HttpError(501, 'voy_links_unsupported', 'This Voy server cannot store links yet. The Voy change that adds link resources has to ship first.');
    }
    throw error;
  }
}

async function createTask(client, save, spaceId, effortId) {
  const name = taskName(save);
  const { result, portfolio, skipped } = await applyWithRetry(client, (p) => {
    checkTarget(p, spaceId, effortId);
    // Recovery after a crash between Voy's commit and ours: reuse an identical open task in the same place.
    if ((p.workItems ?? []).some((w) => w.spaceId === spaceId && (w.effortId ?? null) === (effortId ?? null) && sameName(w.name, name))) return null;
    return { type: 'createWorkItem', spaceId, name, ...(effortId ? { effortId } : {}) };
  });
  if (skipped) return portfolio.workItems.find((w) => w.spaceId === spaceId && (w.effortId ?? null) === (effortId ?? null) && sameName(w.name, name)).id;
  return createdId(result, 'workItems');
}

// How long a send to Voy holds its card before a crashed request's claim can be taken over.
export const VOY_ACTION_LEASE_MS = 2 * 60_000;

export async function pushToVoy(env, save, { kind, spaceId, effortId = null }, { now, client = createVoyClient(env) }) {
  if (!['voy_resource', 'voy_task'].includes(kind)) throw new HttpError(400, 'invalid_action');
  if (typeof spaceId !== 'string' || !spaceId) throw new HttpError(400, 'invalid_action', 'spaceId required');
  if (effortId !== null && typeof effortId !== 'string') throw new HttpError(400, 'invalid_action', 'effortId');
  const db = env.DB;
  const existing = await db.prepare('SELECT * FROM actions WHERE save_id = ? AND kind = ?').bind(save.id, kind).first();
  if (existing?.state === 'done') return { already: true, voyId: existing.voy_id, spaceId: existing.voy_space_id, effortId: existing.voy_effort_id };
  const t = now();
  // Claim the action atomically before writing to Voy. A send already in flight holds it, so a second
  // tab is refused instead of writing to Voy too. A claim older than the lease (a crashed request) can
  // be taken over; Voy's own dedupe then stops a duplicate.
  const claim = crypto.randomUUID();
  const staleBefore = new Date(Date.parse(t) - VOY_ACTION_LEASE_MS).toISOString();
  const claimed = await db
    .prepare(
      `INSERT INTO actions (save_id, kind, state, voy_space_id, voy_effort_id, claim, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?)
       ON CONFLICT (save_id, kind) DO UPDATE SET state = 'pending', voy_space_id = excluded.voy_space_id, voy_effort_id = excluded.voy_effort_id, claim = excluded.claim, error = NULL, updated_at = excluded.updated_at
       WHERE actions.state = 'failed' OR (actions.state = 'pending' AND actions.updated_at <= ?)`,
    )
    .bind(save.id, kind, spaceId, effortId, claim, t, t, staleBefore)
    .run();
  if (!claimed.meta?.changes) {
    const current = await db.prepare('SELECT * FROM actions WHERE save_id = ? AND kind = ?').bind(save.id, kind).first();
    if (current?.state === 'done') return { already: true, voyId: current.voy_id, spaceId: current.voy_space_id, effortId: current.voy_effort_id };
    throw new HttpError(409, 'voy_action_in_progress', 'This card is already being sent to Voy. Wait for that to finish, then refresh.');
  }
  try {
    let voyId;
    let linkNote = null;
    if (kind === 'voy_resource') {
      voyId = await linkPost(client, save, spaceId, effortId);
    } else {
      voyId = await createTask(client, save, spaceId, effortId);
      // A Voy work item has no body or URL, so the post is also linked to the same place when Voy can.
      try {
        await linkPost(client, save, spaceId, effortId);
      } catch (error) {
        linkNote = error.code === 'voy_links_unsupported' ? 'Task created. The post link wasn’t attached because this Voy server cannot store links yet.' : 'Task created. Attaching the post link failed.';
      }
    }
    // Only the request that still holds the claim records the outcome, so the stored target always
    // matches the stored Voy id.
    await db
      .prepare("UPDATE actions SET state = 'done', voy_id = ?, error = NULL, claim = NULL, updated_at = ? WHERE save_id = ? AND kind = ? AND claim = ?")
      .bind(voyId, now(), save.id, kind, claim)
      .run();
    return { already: false, voyId, spaceId, effortId, note: linkNote };
  } catch (error) {
    await db
      .prepare("UPDATE actions SET state = 'failed', error = ?, claim = NULL, updated_at = ? WHERE save_id = ? AND kind = ? AND claim = ?")
      .bind(String(error.code ?? error.message).slice(0, 200), now(), save.id, kind, claim)
      .run();
    throw error;
  }
}
