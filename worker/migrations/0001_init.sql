-- Socials v1 schema. Additive migrations only. See docs/decisions/0001-architecture.md.

-- John's own Threads posts and replies (public text, from the official API).
CREATE TABLE posts (
  id            TEXT PRIMARY KEY,                 -- Threads media id
  permalink     TEXT NOT NULL,
  shortcode     TEXT,
  text          TEXT,
  media_type    TEXT,                             -- TEXT_POST | IMAGE | VIDEO | CAROUSEL_ALBUM | AUDIO | REPOST_FACADE
  media_url     TEXT,
  thumbnail_url TEXT,
  kind          TEXT NOT NULL CHECK (kind IN ('post', 'reply')),
  is_quote      INTEGER NOT NULL DEFAULT 0,
  posted_at     TEXT NOT NULL,
  likes         INTEGER,
  replies       INTEGER,
  reposts       INTEGER,
  quotes        INTEGER,
  views         INTEGER,
  fetched_at    TEXT NOT NULL
);
CREATE INDEX posts_posted_at ON posts (posted_at DESC);

-- Posts John saved on Threads, as harvested by the extension.
CREATE TABLE saves (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  post_code       TEXT NOT NULL UNIQUE,           -- shortcode in /post/<code>
  url             TEXT NOT NULL,                  -- https://www.threads.com/@handle/post/<code>
  handle          TEXT NOT NULL,
  posted_at       TEXT,
  first_seen_at   TEXT NOT NULL,
  last_seen_at    TEXT NOT NULL,
  first_seen_run  INTEGER,
  backfill        INTEGER NOT NULL DEFAULT 0,     -- seen before the first complete sync; saved-at unknown
  page_position   INTEGER,                        -- 0 = top of the Saved page at last sighting
  media_kind      TEXT NOT NULL DEFAULT 'text' CHECK (media_kind IN ('text', 'image', 'carousel', 'video', 'link')),
  outbound_links  TEXT NOT NULL DEFAULT '[]',     -- JSON array of https URLs
  private_text    TEXT,                           -- PRIVATE: enrichment input only, never rendered publicly
  text_hash       TEXT,
  dup_group       TEXT,                           -- post_code of the earliest near-identical save
  removed_at      TEXT                            -- unsaved on Threads (seen missing in a complete sync)
);
CREATE INDEX saves_order ON saves (removed_at, first_seen_at DESC, page_position);

CREATE TABLE save_meta (
  save_id           INTEGER PRIMARY KEY REFERENCES saves (id),
  gist              TEXT,
  next_step         TEXT,
  effort_min        INTEGER,
  themes            TEXT NOT NULL DEFAULT '[]',
  themes_edited     INTEGER NOT NULL DEFAULT 0,   -- John edited themes; re-enrichment keeps them
  project_matches   TEXT NOT NULL DEFAULT '[]',   -- JSON [{spaceId, why}]
  tools             TEXT NOT NULL DEFAULT '[]',   -- JSON [{name, url}]
  status            TEXT NOT NULL DEFAULT 'inbox' CHECK (status IN ('inbox', 'to-try', 'doing', 'done', 'learned', 'let-go')),
  status_changed_at TEXT,
  snooze_until      TEXT,
  public_note       TEXT,
  private_note      TEXT,
  is_public         INTEGER NOT NULL DEFAULT 0,
  enriched_at       TEXT,
  model             TEXT,
  enrich_error      TEXT,
  updated_at        TEXT
);
CREATE INDEX save_meta_public ON save_meta (is_public);

CREATE TABLE actions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  save_id       INTEGER NOT NULL REFERENCES saves (id),
  kind          TEXT NOT NULL CHECK (kind IN ('voy_resource', 'voy_task')),
  state         TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done', 'failed')),
  voy_id        TEXT,
  voy_space_id  TEXT,
  voy_effort_id TEXT,
  error         TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  UNIQUE (save_id, kind)
);

CREATE TABLE sync_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  source      TEXT NOT NULL,                     -- extension | test
  mode        TEXT NOT NULL CHECK (mode IN ('quick', 'full')),
  trigger     TEXT,                              -- load | button | stale | manual
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  complete    INTEGER NOT NULL DEFAULT 0,
  found       INTEGER NOT NULL DEFAULT 0,
  new         INTEGER NOT NULL DEFAULT 0,
  removed     INTEGER NOT NULL DEFAULT 0,
  restored    INTEGER NOT NULL DEFAULT 0,
  error       TEXT
);

CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
