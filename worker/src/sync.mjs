// Merges one harvest from the extension into `saves`. See ADR 0001 "Sync".
import { HttpError } from './http.mjs';
import { normalizeBatch } from './normalize.mjs';
import { assignDupGroups, textHash } from './similarity.mjs';

const CHUNK = 80;
// A "complete" full harvest that finds fewer than this share of active saves is treated as partial.
export const REMOVAL_GUARD = 0.5;

async function batched(db, statements) {
  const results = [];
  for (let i = 0; i < statements.length; i += CHUNK) {
    results.push(...(await db.batch(statements.slice(i, i + CHUNK))));
  }
  return results;
}

export function parseSyncPayload(body) {
  if (!body || typeof body !== 'object') throw new HttpError(400, 'invalid_payload');
  const mode = body.mode === 'full' ? 'full' : body.mode === 'quick' ? 'quick' : null;
  if (!mode) throw new HttpError(400, 'invalid_payload', 'mode must be quick or full');
  if (!Array.isArray(body.items)) throw new HttpError(400, 'invalid_payload', 'items must be an array');
  const trigger = ['load', 'button', 'stale', 'manual'].includes(body.trigger) ? body.trigger : 'load';
  return { mode, trigger, complete: mode === 'full' && body.complete === true, items: normalizeBatch(body.items), dropped: body.items.length };
}

export async function applySync(db, payload, { now, source = 'extension' }) {
  const { mode, trigger, complete, items } = payload;
  const startedAt = now();
  const run = await db
    .prepare('INSERT INTO sync_runs (source, mode, trigger, started_at, complete) VALUES (?, ?, ?, ?, ?) RETURNING id')
    .bind(source, mode, trigger, startedAt, complete ? 1 : 0)
    .first();
  const runId = run.id;

  try {
    const { results: existingRows } = await db.prepare('SELECT id, post_code, removed_at, private_text, text_hash, dup_group FROM saves').all();
    const existing = new Map(existingRows.map((r) => [r.post_code, r]));
    const priorComplete = await db
      .prepare("SELECT 1 AS ok FROM sync_runs WHERE mode = 'full' AND complete = 1 AND error IS NULL AND id != ? LIMIT 1")
      .bind(runId)
      .first();
    const backfill = priorComplete ? 0 : 1;

    const statements = [];
    const created = [];
    const textChanged = [];
    let restored = 0;
    for (const item of items) {
      const hash = item.text ? await textHash(item.text) : null;
      const links = JSON.stringify(item.links);
      const row = existing.get(item.code);
      if (row) {
        if (row.removed_at) restored++;
        if (hash && hash !== row.text_hash) textChanged.push(item);
        statements.push(
          db
            .prepare(
              `UPDATE saves SET last_seen_at = ?, page_position = ?, posted_at = COALESCE(posted_at, ?),
                 media_kind = ?, outbound_links = CASE WHEN ? = '[]' THEN outbound_links ELSE ? END,
                 private_text = COALESCE(?, private_text), text_hash = COALESCE(?, text_hash), removed_at = NULL
               WHERE id = ?`,
            )
            .bind(startedAt, item.position, item.postedAt, item.mediaKind, links, links, item.text, hash, row.id),
        );
      } else {
        created.push(item);
        if (item.text) textChanged.push(item);
        statements.push(
          db
            .prepare(
              `INSERT INTO saves (post_code, url, handle, posted_at, first_seen_at, last_seen_at, first_seen_run, backfill,
                 page_position, media_kind, outbound_links, private_text, text_hash)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(item.code, item.url, item.handle, item.postedAt, startedAt, startedAt, runId, backfill, item.position, item.mediaKind, links, item.text, hash),
        );
      }
    }
    await batched(db, statements);

    let newIds = [];
    if (created.length) {
      const ids = [];
      for (let i = 0; i < created.length; i += CHUNK) {
        const slice = created.slice(i, i + CHUNK);
        const { results } = await db
          .prepare(`SELECT id FROM saves WHERE post_code IN (${slice.map(() => '?').join(',')})`)
          .bind(...slice.map((c) => c.code))
          .all();
        ids.push(...results.map((r) => r.id));
      }
      newIds = ids;
    }
    // Every save needs its metadata row. Creating them for all saves that lack one (not only this
    // run's new saves) also repairs a run that failed between the two inserts and was retried.
    await db.prepare('INSERT OR IGNORE INTO save_meta (save_id, updated_at) SELECT id, ? FROM saves WHERE id NOT IN (SELECT save_id FROM save_meta)').bind(startedAt).run();

    // Near-duplicates: compare new or changed texts with everything already stored.
    if (textChanged.length) {
      const pool = existingRows.filter((r) => r.private_text).map((r) => ({ code: r.post_code, text: r.private_text, group: r.dup_group }));
      const incoming = textChanged.map((i) => ({ code: i.code, text: i.text }));
      const incomingCodes = new Set(incoming.map((i) => i.code));
      const groups = assignDupGroups(pool.filter((p) => !incomingCodes.has(p.code)), incoming);
      await batched(db, [...groups].map(([code, group]) => db.prepare('UPDATE saves SET dup_group = ? WHERE post_code = ?').bind(group, code)));
    }

    // Removals: only a complete full harvest, and only when it looks like the whole list.
    let removed = 0;
    let note = null;
    if (complete) {
      const seen = new Set(items.map((i) => i.code));
      const active = existingRows.filter((r) => !r.removed_at);
      const missing = active.filter((r) => !seen.has(r.post_code));
      if (missing.length && items.length < active.length * REMOVAL_GUARD) {
        note = `partial harvest: found ${items.length} of ${active.length} active saves; removals skipped`;
      } else if (missing.length) {
        await batched(db, missing.map((r) => db.prepare('UPDATE saves SET removed_at = ? WHERE id = ? AND removed_at IS NULL').bind(startedAt, r.id)));
        removed = missing.length;
      }
    }

    const summary = { runId, mode, complete, found: items.length, new: created.length, removed, restored, newIds, note };
    await db
      .prepare('UPDATE sync_runs SET finished_at = ?, found = ?, new = ?, removed = ?, restored = ?, complete = ?, error = ? WHERE id = ?')
      .bind(now(), items.length, created.length, removed, restored, complete && !note ? 1 : 0, note, runId)
      .run();
    return summary;
  } catch (error) {
    // A run that failed partway is never complete, whatever it started as.
    await db.prepare('UPDATE sync_runs SET finished_at = ?, error = ?, complete = 0 WHERE id = ?').bind(now(), String(error?.message ?? error).slice(0, 500), runId).run();
    throw error;
  }
}

export function runView(row) {
  if (!row) return null;
  return {
    id: row.id,
    source: row.source,
    mode: row.mode,
    trigger: row.trigger,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    complete: !!row.complete,
    found: row.found,
    new: row.new,
    removed: row.removed,
    restored: row.restored,
    error: row.error,
  };
}

export async function syncStatus(db) {
  const last = runView(await db.prepare('SELECT * FROM sync_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1').first());
  const lastFull = runView(await db.prepare("SELECT * FROM sync_runs WHERE mode = 'full' AND complete = 1 AND finished_at IS NOT NULL AND error IS NULL ORDER BY id DESC LIMIT 1").first());
  const counts = await db
    .prepare('SELECT SUM(CASE WHEN removed_at IS NULL THEN 1 ELSE 0 END) AS active, SUM(CASE WHEN removed_at IS NULL THEN 0 ELSE 1 END) AS removed FROM saves')
    .first();
  return { last: last ?? null, lastFull: lastFull ?? null, active: counts?.active ?? 0, removed: counts?.removed ?? 0 };
}
