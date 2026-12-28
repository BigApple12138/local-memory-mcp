// SQLite WAL + FTS5 (trigram) schema and connection helpers using Node 22 built-in node:sqlite.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from './config.mjs';
import { buildShortTokens, SHORT_INDEX_VERSION } from './short-index.mjs';

export const SCHEMA_VERSION = 5;

const SHORT_FTS_DDL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS events_short_fts USING fts5(
    tokens,
    content='',
    detail=none,
    contentless_delete=1,
    tokenize='unicode61 remove_diacritics 0'
  );

  CREATE VIRTUAL TABLE IF NOT EXISTS notes_short_fts USING fts5(
    tokens,
    content='',
    detail=none,
    contentless_delete=1,
    tokenize='unicode61 remove_diacritics 0'
  );
`;

export function getDefaultDbPath() {
  return loadConfig().dbPath;
}

export function ensureDbDir(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
}

export function openWriteDb(dbPath = getDefaultDbPath()) {
  ensureDbDir(dbPath);
  const db = new DatabaseSync(dbPath);
  // Set busy_timeout FIRST so journal_mode / DDL never throw immediate SQLITE_BUSY under concurrency
  db.exec(`PRAGMA busy_timeout = 8000;`);
  const mode = db.prepare(`PRAGMA journal_mode;`).get()?.journal_mode;
  if (String(mode || '').toLowerCase() !== 'wal') {
    db.exec(`PRAGMA journal_mode = WAL;`);
  }
  db.exec(`
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA foreign_keys = ON;
  `);

  const ver = Number(db.prepare(`PRAGMA user_version;`).get()?.user_version || 0);
  if (ver < SCHEMA_VERSION) {
    initSchema(db);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  }
  ensureShortIndex(db);
  return db;
}

// Builds/repairs the 1–2 char bigram FTS index. Runs once after a schema upgrade (atomic with the
// meta marker), and repairs missing tables if the DB was tampered with.
export function ensureShortIndex(db) {
  const cur = db.prepare(`SELECT value FROM meta WHERE key = 'short_index_version'`).get()?.value;
  const tableCount = Number(db.prepare(
    `SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name IN ('events_short_fts', 'notes_short_fts')`
  ).get()?.c || 0);
  if (cur === SHORT_INDEX_VERSION && tableCount === 2) return false;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`DROP TABLE IF EXISTS events_short_fts; DROP TABLE IF EXISTS notes_short_fts;`);
    db.exec(SHORT_FTS_DDL);
    const insertEvent = db.prepare(`INSERT INTO events_short_fts(rowid, tokens) VALUES (?, ?)`);
    const readEvents = db.prepare(`SELECT id, content, files_touched FROM events WHERE id > ? ORDER BY id LIMIT 2000`);
    let lastEvId = 0;
    for (;;) {
      const batch = readEvents.all(lastEvId);
      if (!batch.length) break;
      for (const row of batch) {
        const tokens = buildShortTokens(row.content, row.files_touched);
        if (tokens) insertEvent.run(row.id, tokens);
        lastEvId = row.id;
      }
    }
    const insertNote = db.prepare(`INSERT INTO notes_short_fts(rowid, tokens) VALUES (?, ?)`);
    const readNotes = db.prepare(`SELECT id, title, content FROM notes WHERE id > ? ORDER BY id LIMIT 500`);
    let lastNoteId = 0;
    for (;;) {
      const batch = readNotes.all(lastNoteId);
      if (!batch.length) break;
      for (const row of batch) {
        const tokens = buildShortTokens(row.title, row.content);
        if (tokens) insertNote.run(row.id, tokens);
        lastNoteId = row.id;
      }
    }
    db.prepare(
      `INSERT INTO meta(key, value) VALUES ('short_index_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(SHORT_INDEX_VERSION);
    db.exec('COMMIT');
    return true;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function openReadDb(dbPath = getDefaultDbPath()) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA query_only = ON;
    PRAGMA temp_store = MEMORY;
  `);
  return db;
}

export function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_uid   TEXT PRIMARY KEY,
      tool          TEXT NOT NULL,
      raw_id        TEXT NOT NULL,
      repo          TEXT DEFAULT '',
      cwd           TEXT DEFAULT '',
      title         TEXT DEFAULT '',
      preview       TEXT DEFAULT '',
      started_at    TEXT DEFAULT '',
      updated_at    TEXT DEFAULT '',
      turn_count    INTEGER DEFAULT 0,
      event_count   INTEGER DEFAULT 0,
      source_path   TEXT NOT NULL,
      source_key    TEXT DEFAULT '',
      file_mtime_ms INTEGER DEFAULT 0,
      file_size     INTEGER DEFAULT 0,
      byte_offset   INTEGER DEFAULT 0,
      last_seq      INTEGER DEFAULT 0,
      head_hash     TEXT DEFAULT '',
      tail_hash     TEXT DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_tool_updated ON sessions(tool, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_repo_updated ON sessions(repo, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);

    CREATE TABLE IF NOT EXISTS events (
      id            INTEGER PRIMARY KEY,
      session_uid   TEXT NOT NULL REFERENCES sessions(session_uid) ON DELETE CASCADE,
      seq           INTEGER NOT NULL,
      role          TEXT NOT NULL,
      event_type    TEXT DEFAULT '',
      created_at    TEXT DEFAULT '',
      content       TEXT NOT NULL,
      tool_names    TEXT DEFAULT '',
      files_touched TEXT DEFAULT '',
      UNIQUE(session_uid, seq)
    );

    CREATE INDEX IF NOT EXISTS idx_events_session_seq ON events(session_uid, seq);
    CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
      content,
      files_touched,
      tool_names,
      content='events',
      content_rowid='id',
      tokenize='trigram'
    );

    CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
      INSERT INTO events_fts(rowid, content, files_touched, tool_names)
      VALUES (new.id, new.content, new.files_touched, new.tool_names);
    END;

    CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
      INSERT INTO events_fts(events_fts, rowid, content, files_touched, tool_names)
      VALUES ('delete', old.id, old.content, old.files_touched, old.tool_names);
    END;

    CREATE TRIGGER IF NOT EXISTS events_au AFTER UPDATE ON events BEGIN
      INSERT INTO events_fts(events_fts, rowid, content, files_touched, tool_names)
      VALUES ('delete', old.id, old.content, old.files_touched, old.tool_names);
      INSERT INTO events_fts(rowid, content, files_touched, tool_names)
      VALUES (new.id, new.content, new.files_touched, new.tool_names);
    END;

    CREATE TABLE IF NOT EXISTS notes (
      id            INTEGER PRIMARY KEY,
      note_uid      TEXT UNIQUE NOT NULL,
      source        TEXT NOT NULL,
      title         TEXT DEFAULT '',
      repo          TEXT DEFAULT '',
      file_path     TEXT NOT NULL,
      updated_at    TEXT DEFAULT '',
      file_mtime_ms     INTEGER DEFAULT 0,
      file_size         INTEGER DEFAULT 0,
      truncated         INTEGER DEFAULT 0,
      max_chars_applied INTEGER DEFAULT 0,
      content           TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_notes_source_updated ON notes(source, updated_at DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
      title,
      content,
      file_path,
      content='notes',
      content_rowid='id',
      tokenize='trigram'
    );

    CREATE TRIGGER IF NOT EXISTS notes_ai AFTER INSERT ON notes BEGIN
      INSERT INTO notes_fts(rowid, title, content, file_path)
      VALUES (new.id, new.title, new.content, new.file_path);
    END;

    CREATE TRIGGER IF NOT EXISTS notes_ad AFTER DELETE ON notes BEGIN
      INSERT INTO notes_fts(notes_fts, rowid, title, content, file_path)
      VALUES ('delete', old.id, old.title, old.content, old.file_path);
    END;

    CREATE TRIGGER IF NOT EXISTS notes_au AFTER UPDATE ON notes BEGIN
      INSERT INTO notes_fts(notes_fts, rowid, title, content, file_path)
      VALUES ('delete', old.id, old.title, old.content, old.file_path);
      INSERT INTO notes_fts(rowid, title, content, file_path)
      VALUES (new.id, new.title, new.content, new.file_path);
    END;

    CREATE TABLE IF NOT EXISTS meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    ${SHORT_FTS_DDL}
  `);

  const cols = new Set(db.prepare(`PRAGMA table_info(sessions);`).all().map((c) => c.name));
  if (!cols.has('source_key')) {
    db.exec(`ALTER TABLE sessions ADD COLUMN source_key TEXT DEFAULT '';`);
  }
  if (!cols.has('byte_offset')) {
    db.exec(`ALTER TABLE sessions ADD COLUMN byte_offset INTEGER DEFAULT 0;`);
  }
  if (!cols.has('last_seq')) {
    db.exec(`ALTER TABLE sessions ADD COLUMN last_seq INTEGER DEFAULT 0;`);
  }
  if (!cols.has('head_hash')) {
    db.exec(`ALTER TABLE sessions ADD COLUMN head_hash TEXT DEFAULT '';`);
  }
  if (!cols.has('tail_hash')) {
    db.exec(`ALTER TABLE sessions ADD COLUMN tail_hash TEXT DEFAULT '';`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_source_key ON sessions(source_key);`);

  const noteCols = new Set(db.prepare(`PRAGMA table_info(notes);`).all().map((c) => c.name));
  let migratedNotes = false;
  if (!noteCols.has('truncated')) {
    db.exec(`ALTER TABLE notes ADD COLUMN truncated INTEGER DEFAULT 0;`);
    migratedNotes = true;
  }
  if (!noteCols.has('max_chars_applied')) {
    db.exec(`ALTER TABLE notes ADD COLUMN max_chars_applied INTEGER DEFAULT 0;`);
    migratedNotes = true;
  }
  if (migratedNotes) {
    // Conservatively flag legacy notes >= 19KB so both 20KB and 80KB old truncations auto-upgrade cleanly
    db.exec(`UPDATE notes SET truncated = 1 WHERE max_chars_applied = 0 AND length(content) >= 19000;`);
  }
}
