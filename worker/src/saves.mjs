// Saved-post reads and edits. Public reads select explicit public columns only.
import { HttpError } from './http.mjs';
import { clampText } from './normalize.mjs';

export const STATUSES = ['inbox', 'to-try', 'doing', 'done', 'learned', 'let-go'];

const parse = (text, fallback) => {
  try {
    return JSON.parse(text ?? '');
  } catch {
    return fallback;
  }
};

function ownerView(row, actions) {
  return {
    id: row.id,
    code: row.post_code,
    url: row.url,
    handle: row.handle,
    postedAt: row.posted_at,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    backfill: !!row.backfill,
    position: row.page_position,
    mediaKind: row.media_kind,
    links: parse(row.outbound_links, []),
    text: row.private_text,
    dupGroup: row.dup_group,
    removedAt: row.removed_at,
    meta: {
      gist: row.gist,
      nextStep: row.next_step,
      effortMin: row.effort_min,
      themes: parse(row.themes, []),
      themesEdited: !!row.themes_edited,
      projectMatches: parse(row.project_matches, []),
      tools: parse(row.tools, []),
      status: row.status ?? 'inbox',
      statusChangedAt: row.status_changed_at,
      snoozeUntil: row.snooze_until,
      publicNote: row.public_note,
      privateNote: row.private_note,
      isPublic: !!row.is_public,
      enrichedAt: row.enriched_at,
      model: row.model,
      enrichError: row.enrich_error,
    },
    actions: actions.filter((a) => a.save_id === row.id).map((a) => ({ kind: a.kind, state: a.state, voyId: a.voy_id, spaceId: a.voy_space_id, effortId: a.voy_effort_id, error: a.error, createdAt: a.created_at, updatedAt: a.updated_at })),
  };
}

const OWNER_SELECT = `SELECT s.*, m.gist, m.next_step, m.effort_min, m.themes, m.themes_edited, m.project_matches, m.tools, m.status,
  m.status_changed_at, m.snooze_until, m.public_note, m.private_note, m.is_public, m.enriched_at, m.model, m.enrich_error
  FROM saves s LEFT JOIN save_meta m ON m.save_id = s.id`;

const ORDER = 'ORDER BY s.first_seen_at DESC, s.page_position ASC, s.id DESC';

export async function listOwnerSaves(db, { includeRemoved = false } = {}) {
  const where = includeRemoved ? '' : 'WHERE s.removed_at IS NULL';
  const { results } = await db.prepare(`${OWNER_SELECT} ${where} ${ORDER}`).all();
  const { results: actions } = await db.prepare('SELECT * FROM actions').all();
  return results.map((row) => ownerView(row, actions));
}

export async function getOwnerSave(db, id) {
  const row = await db.prepare(`${OWNER_SELECT} WHERE s.id = ?`).bind(id).first();
  if (!row) throw new HttpError(404, 'not_found');
  const { results: actions } = await db.prepare('SELECT * FROM actions WHERE save_id = ?').bind(id).all();
  return ownerView(row, actions);
}

// The public shelf: only saves John marked public, and only these fields.
export async function listPublicShelf(db) {
  const { results } = await db
    .prepare(
      `SELECT s.url AS url, s.handle AS handle, s.post_code AS code, m.public_note AS public_note, m.themes AS themes
       FROM saves s JOIN save_meta m ON m.save_id = s.id
       WHERE m.is_public = 1 AND s.removed_at IS NULL ${ORDER}`,
    )
    .all();
  return results.map((r) => ({ url: r.url, handle: r.handle, code: r.code, publicNote: r.public_note ?? null, themes: parse(r.themes, []) }));
}

function cleanThemes(list) {
  if (!Array.isArray(list)) throw new HttpError(400, 'invalid_patch', 'themes must be an array');
  const out = [];
  for (const t of list) {
    if (typeof t !== 'string') continue;
    const v = t.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 40);
    if (v && !out.includes(v)) out.push(v);
  }
  return out.slice(0, 8);
}

export async function patchSave(db, id, patch, { now }) {
  if (!patch || typeof patch !== 'object') throw new HttpError(400, 'invalid_patch');
  const current = await db.prepare('SELECT m.save_id, m.status FROM save_meta m JOIN saves s ON s.id = m.save_id WHERE m.save_id = ?').bind(id).first();
  if (!current) throw new HttpError(404, 'not_found');
  const sets = [];
  const values = [];
  const set = (column, value) => {
    sets.push(`${column} = ?`);
    values.push(value);
  };
  const t = now();

  if ('status' in patch) {
    if (!STATUSES.includes(patch.status)) throw new HttpError(400, 'invalid_patch', 'unknown status');
    set('status', patch.status);
    if (patch.status !== current.status) set('status_changed_at', t);
    if (!('snoozeUntil' in patch) && !('snoozeDays' in patch)) set('snooze_until', null);
  }
  if ('snoozeDays' in patch) {
    const days = Number(patch.snoozeDays);
    if (![1, 3, 7, 14, 30].includes(days)) throw new HttpError(400, 'invalid_patch', 'snoozeDays must be 1, 3, 7, 14 or 30');
    set('snooze_until', new Date(Date.parse(t) + days * 86_400_000).toISOString());
  } else if ('snoozeUntil' in patch) {
    if (patch.snoozeUntil !== null && !Number.isFinite(Date.parse(patch.snoozeUntil))) throw new HttpError(400, 'invalid_patch', 'snoozeUntil');
    set('snooze_until', patch.snoozeUntil === null ? null : new Date(Date.parse(patch.snoozeUntil)).toISOString());
  }
  for (const [key, column, max] of [
    ['publicNote', 'public_note', 500],
    ['privateNote', 'private_note', 4000],
    ['gist', 'gist', 240],
    ['nextStep', 'next_step', 160],
  ]) {
    if (key in patch) {
      const v = clampText(patch[key], max);
      if (v === undefined) throw new HttpError(400, 'invalid_patch', `${key} must be text`);
      set(column, v);
    }
  }
  if ('isPublic' in patch) {
    if (typeof patch.isPublic !== 'boolean') throw new HttpError(400, 'invalid_patch', 'isPublic must be boolean');
    set('is_public', patch.isPublic ? 1 : 0);
  }
  if ('themes' in patch) {
    set('themes', JSON.stringify(cleanThemes(patch.themes)));
    set('themes_edited', 1);
  }
  if ('effortMin' in patch) {
    const n = Number(patch.effortMin);
    if (!Number.isInteger(n) || n < 1 || n > 600) throw new HttpError(400, 'invalid_patch', 'effortMin');
    set('effort_min', n);
  }
  if (!sets.length) throw new HttpError(400, 'invalid_patch', 'nothing to change');
  set('updated_at', t);
  await db.prepare(`UPDATE save_meta SET ${sets.join(', ')} WHERE save_id = ?`).bind(...values, id).run();
  return getOwnerSave(db, id);
}

// Rename or merge a theme across every save (Themes view "edit").
export async function renameTheme(db, from, to, { now }) {
  const source = typeof from === 'string' ? from.trim().toLowerCase() : '';
  const target = typeof to === 'string' ? to.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 40) : '';
  if (!source) throw new HttpError(400, 'invalid_patch', 'from');
  const { results } = await db.prepare("SELECT save_id, themes FROM save_meta WHERE themes LIKE ?").bind(`%${JSON.stringify(source).slice(1, -1)}%`).all();
  const statements = [];
  for (const row of results) {
    const themes = parse(row.themes, []);
    if (!themes.includes(source)) continue;
    const next = [];
    for (const theme of themes.map((x) => (x === source ? target : x))) if (theme && !next.includes(theme)) next.push(theme);
    statements.push(db.prepare('UPDATE save_meta SET themes = ?, themes_edited = 1, updated_at = ? WHERE save_id = ?').bind(JSON.stringify(next), now(), row.save_id));
  }
  if (statements.length) await db.batch(statements);
  return { changed: statements.length };
}
