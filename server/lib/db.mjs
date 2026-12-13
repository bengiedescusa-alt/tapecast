// SQLite storage, using the database engine built into Node.

import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR } from './config.mjs';

mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, 'tapecast.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS users (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
    pass       TEXT NOT NULL,
    role       TEXT NOT NULL DEFAULT 'member',
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    hash       TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen  INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS invites (
    hash       TEXT PRIMARY KEY,
    created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS videos (
    id              TEXT PRIMARY KEY,
    owner_id        INTEGER NOT NULL REFERENCES users(id),
    title           TEXT NOT NULL,
    title_source    TEXT NOT NULL DEFAULT 'default',
    created_at      INTEGER NOT NULL,
    status          TEXT NOT NULL,
    next_seq        INTEGER NOT NULL DEFAULT 0,
    bytes           INTEGER NOT NULL DEFAULT 0,
    duration_ms     INTEGER NOT NULL DEFAULT 0,
    source_ms       INTEGER NOT NULL DEFAULT 0,
    width           INTEGER NOT NULL DEFAULT 0,
    height          INTEGER NOT NULL DEFAULT 0,
    has_audio       INTEGER NOT NULL DEFAULT 0,
    summary         TEXT NOT NULL DEFAULT '',
    chapters        TEXT NOT NULL DEFAULT '[]',
    transcript_text TEXT NOT NULL DEFAULT '',
    steps           TEXT NOT NULL DEFAULT '{}',
    edit            TEXT NOT NULL DEFAULT '',
    version         INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS videos_owner ON videos (owner_id, created_at DESC);
`);

// Changes since 0.2.0, one entry per step. The tables above are the 0.2.0
// layout and must not be edited: a database made by an older version only gains
// what is listed here. PRAGMA user_version counts the steps already applied.
// Add new steps at the end and never change one that has shipped.
const MIGRATIONS = [
  // 1: comments, reactions, viewing records and the activity feed.
  //    Times ("at", "ranges") are seconds on the original recording, like the
  //    transcript, so they stay in step when a video is edited.
  `
  ALTER TABLE videos ADD COLUMN comments TEXT NOT NULL DEFAULT 'anyone';
  ALTER TABLE videos ADD COLUMN talk_rev INTEGER NOT NULL DEFAULT 0;

  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE views (
    id          TEXT PRIMARY KEY,
    video_id    TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    viewer_key  TEXT NOT NULL,
    user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    started_at  INTEGER NOT NULL,
    last_seen   INTEGER NOT NULL,
    ranges      TEXT NOT NULL DEFAULT '[]',
    watched_ms  INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    counted_at  INTEGER,
    finished_at INTEGER
  );
  CREATE INDEX views_video ON views (video_id, viewer_key, last_seen);

  CREATE TABLE comments (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id   TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    parent_id  INTEGER REFERENCES comments(id) ON DELETE CASCADE,
    user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
    guest_key  TEXT,
    author     TEXT NOT NULL,
    body       TEXT NOT NULL,
    at         REAL,
    created_at INTEGER NOT NULL,
    edited_at  INTEGER,
    deleted    INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX comments_video ON comments (video_id, id);

  CREATE TABLE reactions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id   TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    viewer_key TEXT NOT NULL,
    user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
    emoji      TEXT NOT NULL,
    at         REAL NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX reactions_video ON reactions (video_id, viewer_key);

  CREATE TABLE activity (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    video_id   TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL,
    actor_key  TEXT NOT NULL,
    actor_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
    actor      TEXT NOT NULL,
    comment_id INTEGER REFERENCES comments(id) ON DELETE CASCADE,
    at         REAL,
    detail     TEXT NOT NULL DEFAULT '',
    count      INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    read_at    INTEGER
  );
  CREATE INDEX activity_user ON activity (user_id, id);
  `,
  // 2: sharing controls. Who can watch, the link password (hashed like account
  //    passwords), the download and embed switches, the call-to-action button,
  //    the custom thumbnail, and clicks on the button.
  //    access_rev counts changes to who can watch; it is part of everything the
  //    server signs for a video, so a change cuts off what was handed out before.
  `
  ALTER TABLE videos ADD COLUMN visibility TEXT NOT NULL DEFAULT 'link';
  ALTER TABLE videos ADD COLUMN pass TEXT NOT NULL DEFAULT '';
  ALTER TABLE videos ADD COLUMN access_rev INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE videos ADD COLUMN allow_download INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE videos ADD COLUMN allow_embed INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE videos ADD COLUMN cta_label TEXT NOT NULL DEFAULT '';
  ALTER TABLE videos ADD COLUMN cta_url TEXT NOT NULL DEFAULT '';
  ALTER TABLE videos ADD COLUMN thumb_custom INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE videos ADD COLUMN thumb_rev INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE videos ADD COLUMN thumb_width INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE videos ADD COLUMN thumb_height INTEGER NOT NULL DEFAULT 0;

  CREATE TABLE cta_clicks (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id   TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    viewer_key TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX cta_clicks_video ON cta_clicks (video_id, viewer_key);
  `,
  // 3: the library. Folders (one level, each person's own), the team library
  //    switch per video and each person's default for new videos, and where a
  //    video's original came from: 'webm' for a recording that was uploaded,
  //    'mp4' for one made here by joining clips.
  //    Deleting a folder leaves its videos in place, with no folder.
  `
  CREATE TABLE folders (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL COLLATE NOCASE,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX folders_owner ON folders (owner_id, name);

  ALTER TABLE videos ADD COLUMN folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL;
  ALTER TABLE videos ADD COLUMN team INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE videos ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'webm';
  ALTER TABLE users ADD COLUMN team_default INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX videos_team ON videos (team, created_at DESC);
  CREATE INDEX videos_folder ON videos (folder_id);
  `,
  // 4: documents written from a video's transcript, one per video and kind.
  //    "state" is where the writing stands ('waiting', 'running', 'done',
  //    'failed') and "note" what to tell the owner about it; "request" keeps
  //    what the job needs until it has run. "shown" opens a document to
  //    viewers; "stale" says the video or its transcript changed afterwards.
  //    text_rev counts changes to the transcript's wording, so that the
  //    addresses of captions and transcript files change with it.
  `
  CREATE TABLE documents (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id   TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL,
    markdown   TEXT NOT NULL DEFAULT '',
    state      TEXT NOT NULL DEFAULT 'waiting',
    note       TEXT NOT NULL DEFAULT '',
    fraction   REAL,
    request    TEXT NOT NULL DEFAULT '',
    shown      INTEGER NOT NULL DEFAULT 0,
    stale      INTEGER NOT NULL DEFAULT 0,
    written_at INTEGER,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX documents_video ON documents (video_id, kind);

  ALTER TABLE videos ADD COLUMN text_rev INTEGER NOT NULL DEFAULT 0;
  `,
  // 5: uploaded files, sign-in pacing and the spoken language.
  //    upload_name and upload_size are the name and size of a video file
  //    someone uploaded from their computer ('' and 0 for recordings).
  //    language is the code of the language the transcript was made in, and
  //    language_source how it was chosen: 'auto' (heard), 'server' (the
  //    server's setting), 'user' (the owner's choice) or '' (no transcript yet).
  //    devices are browsers that signed in to an account before, by a hash of
  //    their cookie; unlocks are viewers who typed a video's password before.
  //    Neither lets anyone in: they only spare those browsers the slowing
  //    down that guessing gets.
  `
  ALTER TABLE videos ADD COLUMN upload_name TEXT NOT NULL DEFAULT '';
  ALTER TABLE videos ADD COLUMN upload_size INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE videos ADD COLUMN language TEXT NOT NULL DEFAULT '';
  ALTER TABLE videos ADD COLUMN language_source TEXT NOT NULL DEFAULT '';

  CREATE TABLE devices (
    hash       TEXT NOT NULL,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    last_used  INTEGER NOT NULL,
    PRIMARY KEY (hash, user_id)
  );
  CREATE INDEX devices_user ON devices (user_id, last_used);

  CREATE TABLE unlocks (
    video_id   TEXT NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
    viewer_key TEXT NOT NULL,
    access_rev INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (video_id, viewer_key)
  );
  `,
];

function migrate() {
  let applied = db.prepare('PRAGMA user_version').get().user_version;
  for (; applied < MIGRATIONS.length; applied += 1) {
    // A step either applies whole or not at all, so a crash cannot leave half of it behind.
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[applied]);
      db.exec(`PRAGMA user_version = ${applied + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}
migrate();

const cache = new Map();
function prepare(sql) {
  let statement = cache.get(sql);
  if (!statement) {
    statement = db.prepare(sql);
    cache.set(sql, statement);
  }
  return statement;
}

export const get = (sql, ...params) => prepare(sql).get(...params);
export const all = (sql, ...params) => prepare(sql).all(...params);
export const run = (sql, ...params) => prepare(sql).run(...params);

/** Runs several statements as one change: all of them, or none. */
export function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// --------------------------------------------------------------- settings ---

/** A value the server keeps for itself, made on first use. */
export function setting(key, make) {
  run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', key, make());
  return get('SELECT value FROM settings WHERE key = ?', key).value;
}

// ----------------------------------------------------------------- videos ---

const JSON_COLUMNS = { chapters: [], steps: {}, edit: null };

/** Turns a row of the videos table into a video: its JSON columns are read. */
export function parseVideo(row) {
  if (!row) return null;
  for (const [column, fallback] of Object.entries(JSON_COLUMNS)) {
    try {
      row[column] = row[column] ? JSON.parse(row[column]) : fallback;
    } catch {
      row[column] = fallback;
    }
  }
  return row;
}

export function getVideo(id) {
  return parseVideo(get('SELECT * FROM videos WHERE id = ?', id));
}

/** Updates the given columns. Objects and arrays are stored as JSON. */
export function updateVideo(id, patch) {
  const columns = Object.keys(patch);
  if (!columns.length) return;
  const values = columns.map((column) => {
    const value = patch[column];
    if (column in JSON_COLUMNS) return value == null ? '' : JSON.stringify(value);
    return typeof value === 'boolean' ? Number(value) : value;
  });
  db.prepare(`UPDATE videos SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`).run(...values, id);
}

/** Changes one entry of a video's processing steps. */
export function setStep(id, name, value) {
  const video = getVideo(id);
  if (!video) return;
  updateVideo(id, { steps: { ...video.steps, [name]: value } });
}
