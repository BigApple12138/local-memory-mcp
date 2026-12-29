// Read-only environment & data-source health check for `bitter-memory-mcp doctor`.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_VERSION } from './schema.mjs';
import { SHORT_INDEX_VERSION } from './short-index.mjs';

const MIN_NODE = [22, 15, 0];

function parseNodeVersion(v) {
  const parts = String(v || '').replace(/^v/, '').split('.').map((n) => parseInt(n, 10));
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

function compareVer(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

function checkReadableDir(p) {
  let isDir = false;
  try {
    const st = fs.statSync(p);
    isDir = st.isDirectory();
    if (!isDir) return { path: p, exists: true, isDir: false, readable: false };
    fs.accessSync(p, fs.constants.R_OK);
    return { path: p, exists: true, isDir: true, readable: true };
  } catch (err) {
    const code = err.code || err.message;
    const missing = err.code === 'ENOENT';
    return { path: p, exists: !missing, isDir, readable: false, error: code };
  }
}

function nearestExistingDir(p) {
  let cur = path.resolve(p);
  for (;;) {
    try {
      if (fs.statSync(cur).isDirectory()) return cur;
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) return '';
    cur = parent;
  }
}

function isWritableDir(dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function runDoctor(cfg, { nodeVersion = process.version, platform = process.platform } = {}) {
  const checks = [];
  const add = (id, status, message, detail) => {
    const check = { id, status, message };
    if (detail !== undefined) check.detail = detail;
    checks.push(check);
  };

  const cur = parseNodeVersion(nodeVersion);
  if (compareVer(cur, MIN_NODE) >= 0) add('node', 'ok', `Node.js ${nodeVersion} (>= 22.15.0)`);
  else add('node', 'fail', `Node.js ${nodeVersion} is below the required >= 22.15.0`);

  if (cfg.configPath && fs.existsSync(cfg.configPath)) {
    add('config', 'ok', `Using config ${cfg.configPath}`);
  } else {
    add('config', 'warn', 'No config.json found; using built-in defaults');
  }

  const dbDir = path.dirname(cfg.dbPath);
  const dbExists = fs.existsSync(cfg.dbPath);
  const existingDir = nearestExistingDir(dbDir);
  if (existingDir && isWritableDir(existingDir)) {
    add('db-path', 'ok', `Database ${dbExists ? 'present' : 'not created yet (created on first sync)'} at ${cfg.dbPath}`);
  } else {
    add('db-path', 'fail', `Database directory is not writable: ${dbDir}`);
  }

  if (!dbExists) {
    add('db', 'warn', `Database not found at ${cfg.dbPath}; run "bitter-memory-mcp sync" to create it`);
  } else {
    let db;
    try {
      db = new DatabaseSync(cfg.dbPath, { readOnly: true });
      const uv = Number(db.prepare(`PRAGMA user_version`).get()?.user_version || 0);
      if (uv === SCHEMA_VERSION) {
        add('schema', 'ok', `DB schema version ${uv}`);
      } else {
        add('schema', 'warn', `DB schema version ${uv} != expected ${SCHEMA_VERSION}; the next write sync migrates it automatically`);
      }
      const shortVer = db.prepare(`SELECT value FROM meta WHERE key = 'short_index_version'`).get()?.value || '';
      const shortTables = Number(db.prepare(
        `SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name IN ('events_short_fts', 'notes_short_fts')`
      ).get()?.c || 0);
      if (shortVer === SHORT_INDEX_VERSION && shortTables === 2) {
        add('short-index', 'ok', `Short-term bigram index ready (v${shortVer})`);
      } else {
        add('short-index', 'warn', 'Short-term bigram index missing or outdated; the next write sync rebuilds it');
      }
      const counts = {
        sessions: Number(db.prepare(`SELECT COUNT(*) AS c FROM sessions`).get()?.c || 0),
        events: Number(db.prepare(`SELECT COUNT(*) AS c FROM events`).get()?.c || 0),
        notes: Number(db.prepare(`SELECT COUNT(*) AS c FROM notes`).get()?.c || 0),
      };
      const lastSync = db.prepare(`SELECT value FROM meta WHERE key = 'last_sync_iso'`).get()?.value || '';
      add('db', 'ok', `sessions=${counts.sessions}, events=${counts.events}, notes=${counts.notes}${lastSync ? `, last_sync=${lastSync}` : ''}`, counts);
    } catch (err) {
      add('db', 'fail', `Failed to read database ${cfg.dbPath}: ${err.message}`);
    } finally {
      try { db?.close(); } catch {}
    }
  }

  const enabled = new Set(cfg.enabledTools || []);
  const tools = [];
  for (const tool of Object.keys(cfg.toolPaths || {})) {
    if (!enabled.has(tool)) continue;
    const tp = cfg.toolPaths[tool];
    const dirs = [...new Set([...(tp.sessionsDirs || []), ...(tp.sessionsDir ? [tp.sessionsDir] : [])].filter(Boolean))];
    const results = dirs.map((p) => checkReadableDir(p));
    const good = results.filter((r) => r.exists && r.readable).length;
    const badExisting = results.filter((r) => !r.readable && (r.exists || (r.error && r.error !== 'ENOENT'))).length;
    const status = dirs.length > 0 && good >= 1 && badExisting === 0 ? 'ok' : 'warn';
    tools.push({ tool, status, dirs: results });
  }
  const badTools = tools.filter((t) => t.status !== 'ok');
  if (badTools.length === 0) {
    add('tools', 'ok', `All ${tools.length} enabled agent source paths readable`, tools);
  } else {
    add('tools', 'warn', `Agent source paths missing/unreadable for: ${badTools.map((t) => t.tool).join(', ')}`, tools);
  }

  const noteRoots = [];
  for (const tool of Object.keys(cfg.toolPaths || {})) {
    if (!enabled.has(tool)) continue;
    const tp = cfg.toolPaths[tool];
    for (const d of tp.noteDirs || []) noteRoots.push({ kind: 'tool-note-dir', tool, path: d });
    for (const f of tp.noteFiles || []) noteRoots.push({ kind: 'tool-note-file', tool, path: f });
  }
  for (const kb of cfg.knowledgeBases || []) noteRoots.push({ kind: 'knowledge-base', path: kb.path });
  for (const d of cfg.extraNoteDirs || []) noteRoots.push({ kind: 'extra-note-dir', path: d.path });
  for (const f of cfg.extraNoteFiles || []) noteRoots.push({ kind: 'extra-note-file', path: f.path });
  const noteResults = noteRoots.map((r) => ({ ...r, exists: fs.existsSync(r.path) }));
  const missingNotes = noteResults.filter((r) => !r.exists);
  if (noteRoots.length === 0) {
    add('notes', 'ok', 'No optional Markdown/Obsidian knowledge bases configured');
  } else if (missingNotes.length === 0) {
    add('notes', 'ok', `All ${noteResults.length} note/KB sources present`, noteResults);
  } else {
    add('notes', 'warn', `Missing note/KB paths: ${missingNotes.map((r) => r.path).join(', ')}`, noteResults);
  }

  const summary = {
    ok: checks.filter((c) => c.status === 'ok').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  };
  return { ok: summary.fail === 0, platform, node: nodeVersion, db_path: cfg.dbPath, summary, checks };
}
