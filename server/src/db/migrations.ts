/** Append only: each entry runs once, in order, tracked by SQLite's user_version. */
export const migrations = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    is_admin INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE devices (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    folder TEXT NOT NULL,
    UNIQUE (user_id, folder)
  );
  CREATE TABLE assets (
    id TEXT PRIMARY KEY,
    owner_id INTEGER NOT NULL REFERENCES users(id),
    device_id INTEGER NOT NULL REFERENCES devices(id),
    kind TEXT NOT NULL CHECK (kind IN ('photo', 'video')),
    original_name TEXT NOT NULL,
    rel_path TEXT NOT NULL UNIQUE,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    mime TEXT NOT NULL,
    width INTEGER,
    height INTEGER,
    duration REAL,
    camera TEXT,
    taken_local TEXT NOT NULL,
    taken_subsec TEXT,
    date_source TEXT NOT NULL,
    content_id TEXT,
    live_parent_id TEXT REFERENCES assets(id),
    possible_duplicate_of TEXT REFERENCES assets(id),
    source TEXT NOT NULL,
    thumb_status TEXT NOT NULL DEFAULT 'pending',
    thumb_attempts INTEGER NOT NULL DEFAULT 0,
    thumb_error TEXT,
    added_at INTEGER NOT NULL,
    UNIQUE (owner_id, sha256)
  );
  CREATE INDEX assets_timeline ON assets (owner_id, taken_local DESC, id DESC);
  CREATE INDEX assets_content ON assets (owner_id, content_id) WHERE content_id IS NOT NULL;
  CREATE INDEX assets_live ON assets (live_parent_id) WHERE live_parent_id IS NOT NULL;
  CREATE INDEX assets_thumbs ON assets (added_at) WHERE thumb_status = 'pending';
  CREATE TABLE uploads (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    device_id INTEGER NOT NULL REFERENCES devices(id),
    filename TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    modified_at INTEGER,
    status TEXT NOT NULL,
    asset_id TEXT REFERENCES assets(id),
    error TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX uploads_lookup ON uploads (user_id, sha256, status);
  CREATE TABLE import_files (
    path TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    mtime_ms INTEGER NOT NULL,
    result TEXT NOT NULL,
    error TEXT
  );
  CREATE TABLE import_runs (
    id INTEGER PRIMARY KEY,
    status TEXT NOT NULL,
    total INTEGER NOT NULL DEFAULT 0,
    imported INTEGER NOT NULL DEFAULT 0,
    duplicate INTEGER NOT NULL DEFAULT 0,
    unchanged INTEGER NOT NULL DEFAULT 0,
    unsupported INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  `,
]
