// A small D1-compatible wrapper over node:sqlite for tests and the local dev server.
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS = join(here, '..', 'migrations');

const clean = (v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v);

class Statement {
  constructor(sqlite, sql, params = []) {
    this.sqlite = sqlite;
    this.sql = sql;
    this.params = params;
  }
  bind(...params) {
    // Real D1 rejects more than 100 bound parameters per query; fail the same way here.
    if (params.length > 100) throw new Error(`D1_ERROR: too many SQL variables (${params.length} > 100)`);
    return new Statement(this.sqlite, this.sql, params.map(clean));
  }
  #stmt() {
    return this.sqlite.prepare(this.sql);
  }
  async first(column) {
    const row = this.#stmt().get(...this.params);
    if (!row) return null;
    const plain = { ...row };
    return column ? plain[column] : plain;
  }
  async all() {
    return { success: true, results: this.#stmt().all(...this.params).map((r) => ({ ...r })) };
  }
  async run() {
    const info = this.#stmt().run(...this.params);
    return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }
  runSync() {
    const stmt = this.#stmt();
    if (/\bRETURNING\b/i.test(this.sql) || /^\s*SELECT/i.test(this.sql)) return { success: true, results: stmt.all(...this.params).map((r) => ({ ...r })) };
    const info = stmt.run(...this.params);
    return { success: true, results: [], meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }
}

export function createD1(path = ':memory:', { migrate = true } = {}) {
  const sqlite = new DatabaseSync(path);
  sqlite.exec('PRAGMA foreign_keys = ON');
  if (migrate) {
    sqlite.exec('CREATE TABLE IF NOT EXISTS d1_migrations (name TEXT PRIMARY KEY)');
    for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
      if (sqlite.prepare('SELECT 1 FROM d1_migrations WHERE name = ?').get(file)) continue;
      sqlite.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
      sqlite.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(file);
    }
  }
  return {
    sqlite,
    prepare: (sql) => new Statement(sqlite, sql),
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const out = statements.map((s) => s.runSync());
        sqlite.exec('COMMIT');
        return out;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    async exec(sql) {
      sqlite.exec(sql);
      return { count: 1 };
    },
  };
}
