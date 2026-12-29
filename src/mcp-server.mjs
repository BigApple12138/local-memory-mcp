// Zero-dependency stdio MCP Server for local multi-agent L1/L2 memory + Markdown/Obsidian KB.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadConfig, DEFAULT_TOOLS, PROJECT_ROOT, normalizeRepoName } from './config.mjs';
import { openReadDb } from './schema.mjs';
import { syncAll, isSyncFresh, getAllowedNoteRoots } from './ingest.mjs';
import { MAX_NOTE_FILE_BYTES, redactSecrets, safeSliceStart, normalizeDateBound, normalizePathKey } from './redact.mjs';
import { shortTermToken, SHORT_INDEX_VERSION } from './short-index.mjs';

const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8')).version || '0.6.0';
  } catch {
    return '0.6.0';
  }
})();

const SERVER_INFO = {
  name: 'local-memory-mcp',
  version: PKG_VERSION,
};

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const VALID_TOOLS = new Set(DEFAULT_TOOLS);
const VALID_ROLES = new Set(['user', 'assistant', 'tool', 'summary']);
const SOURCE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const ALLOWED_PRAGMAS = new Set([
  'table_info', 'index_list', 'index_info', 'foreign_key_list', 'database_list', 'user_version', 'query_only',
]);
const MAX_SHORT_SCAN_EVENTS = 30000;

function hasCaseDistinction(str) {
  return str.toLowerCase() !== str.toUpperCase();
}

// SQLite's built-in lower() only folds ASCII A-Z; non-ASCII cased scripts (e.g. Cyrillic, Greek, Latin accents)
// must be case-folded in JavaScript so queries like "Ж" match "ж" consistently across all search modes.
function hasNonAsciiCase(str) {
  const nonAscii = str.replace(/[\x00-\x7f]+/g, '');
  return nonAscii.toLowerCase() !== nonAscii.toUpperCase();
}

function toInt(val, def, min, max) {
  if (val === undefined || val === null || val === '') return def;
  const n = Number(val);
  if (!Number.isFinite(n)) return def;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

function validateEnum(name, val, allowed) {
  if (val === undefined || val === null || val === '') return '';
  if (typeof val !== 'string') throw new Error(`Invalid ${name}: must be a string`);
  const v = val.trim().toLowerCase();
  if (!allowed.has(v)) {
    throw new Error(`Invalid ${name}="${val}". Allowed: ${[...allowed].join(', ')}`);
  }
  return v;
}

function validateSource(val) {
  if (val === undefined || val === null || val === '') return '';
  if (typeof val !== 'string') throw new Error('Invalid source: must be a string');
  const v = val.trim().toLowerCase();
  if (!SOURCE_SLUG_RE.test(v)) {
    throw new Error(`Invalid source="${val}": must match ${SOURCE_SLUG_RE}`);
  }
  return v;
}

function parseBoolArg(val, defaultVal = false) {
  if (val === undefined || val === null || val === '') return defaultVal;
  if (typeof val === 'boolean') return val;
  const v = String(val).trim().toLowerCase();
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  return defaultVal;
}

function isGlobalNoteRepo(repoVal) {
  const r = String(repoVal || '').trim().toLowerCase();
  return !r || r === 'global';
}

function resolveRepoScope(args = {}, cfg, toolName) {
  const strict = Boolean(cfg.strictRepo);
  const crossRepo = parseBoolArg(args.cross_repo, false);
  const explicitRepo = args.repo !== undefined && args.repo !== null
    ? normalizeRepoName(String(args.repo), cfg.repoAliases)
    : '';
  const defaultRepo = cfg.defaultRepo || '';
  const effectiveRepo = explicitRepo || defaultRepo;

  if (strict) {
    if (crossRepo) return { strict: true, crossRepo: true, repo: explicitRepo };
    if (defaultRepo) {
      if (explicitRepo && explicitRepo.toLowerCase() !== defaultRepo.toLowerCase()) {
        throw new Error(
          `Strict repo mode is pinned to "${defaultRepo}" for ${toolName}: refusing repo "${explicitRepo}". Pass cross_repo=true to override.`
        );
      }
      return { strict: true, crossRepo: false, repo: defaultRepo };
    }
    if (!explicitRepo) {
      throw new Error(
        `Strict repo mode is enabled for ${toolName}: pass "repo", configure LOCAL_MEMORY_DEFAULT_REPO / defaultRepo, or explicitly pass cross_repo=true.`
      );
    }
    return { strict: true, crossRepo: false, repo: explicitRepo };
  }
  return { strict: false, crossRepo, repo: crossRepo ? explicitRepo : effectiveRepo };
}

function ensureSynced(cfg, force = false) {
  try {
    if (!force && isSyncFresh(cfg.dbPath, cfg.syncTtlMs)) {
      return { skipped: true, reason: 'fresh' };
    }
    const exists = fs.existsSync(cfg.dbPath);
    return syncAll({ config: cfg, maxAgeMs: (!exists || force) ? 0 : cfg.syncTtlMs });
  } catch (err) {
    if (process.env.LOCAL_MEMORY_DEBUG === '1') {
      process.stderr.write(`[local-memory-mcp] sync warning: ${err.message}\n`);
    }
    return { skipped: true, error: err.message };
  }
}

function buildSnippet(text, terms, radius = 140) {
  if (!text) return '';
  const flat = text.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
  if (flat.length <= radius * 2) return flat;
  const lower = flat.toLowerCase();
  let bestPos = -1;
  for (const t of terms) {
    const idx = lower.indexOf(t.toLowerCase());
    if (idx !== -1 && (bestPos === -1 || idx < bestPos)) bestPos = idx;
  }
  if (bestPos === -1) return safeSliceStart(flat, radius * 2) + '...';
  const start = Math.max(0, bestPos - Math.floor(radius * 0.6));
  const end = Math.min(flat.length, start + radius * 2);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < flat.length ? '...' : '';
  return `${prefix}${safeSliceStart(flat.slice(start), end - start)}${suffix}`;
}

function escapeFtsPhrase(term) {
  return `"${term.replace(/"/g, '""')}"`;
}

function parseQueryTerms(query) {
  return String(query || '')
    .trim()
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 8);
}

function shortIndexReady(db, tableName) {
  try {
    const ver = db.prepare(`SELECT value FROM meta WHERE key = 'short_index_version'`).get()?.value;
    if (ver !== SHORT_INDEX_VERSION) return false;
    return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(tableName));
  } catch {
    return false;
  }
}

function encodeListCursor(row) {
  return Buffer.from(JSON.stringify([row.updated_at || '', row.session_uid]), 'utf8').toString('base64url');
}

function decodeListCursor(raw) {
  try {
    const parsed = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
    if (Array.isArray(parsed) && parsed.length === 2 && parsed.every((v) => typeof v === 'string')) {
      return { updatedAt: parsed[0], sessionUid: parsed[1] };
    }
  } catch {}
  throw new Error('Invalid cursor: pass the next_cursor value returned by a previous sessions_list call');
}

function firstMatchLine(content, terms, { truncated = false } = {}) {
  if (!content || !terms?.length) return null;
  const low = content.toLowerCase();
  let best = -1;
  for (const t of terms) {
    const tl = String(t).toLowerCase();
    if (!tl) continue;
    const idx = low.indexOf(tl);
    if (idx !== -1 && (best === -1 || idx < best)) best = idx;
  }
  if (best === -1) return null;
  // Clipped notes keep their head verbatim but splice a synthetic marker before the tail; matches past
  // the marker cannot be mapped back to file line numbers from stored text alone, so report null.
  if (truncated) {
    const marker = /\n\.\.\.\[truncated \d+ chars\]\.\.\.\n/.exec(low);
    if (!marker || best > marker.index) return null;
  }
  let line = 1;
  for (let i = 0; i < best; i++) if (low.charCodeAt(i) === 10) line += 1;
  return line;
}

function charLen(str) {
  return [...str].length;
}

function getFileSize(p) {
  try { return fs.statSync(p).size; } catch { return 0; }
}

function normalizeForRootCheck(p) {
  const resolved = path.resolve(p);
  // Only fold case on Windows; on macOS, realpathSync.native canonicalizes case-insensitive APFS
  // while preserving distinct casing on case-sensitive APFS volumes.
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function resolveRealSafe(p) {
  try { return normalizeForRootCheck(fs.realpathSync.native(p)); } catch { return normalizeForRootCheck(p); }
}

function isFilesystemRoot(p) {
  const parsed = path.parse(p);
  return normalizeForRootCheck(parsed.root) === normalizeForRootCheck(p);
}

function isUnderAllowedNoteRoots(realFilePath, cfg) {
  const target = normalizeForRootCheck(realFilePath);
  const roots = getAllowedNoteRoots(cfg).map(resolveRealSafe);
  for (const root of roots) {
    if (!root || isFilesystemRoot(root)) continue;
    const rel = path.relative(root, target);
    if (rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

export function getStatus(cfg = loadConfig(), { forceSync = false } = {}) {
  const syncRes = ensureSynced(cfg, forceSync);
  const db = openReadDb(cfg.dbPath);
  try {
    const byTool = db.prepare(`
      SELECT tool,
             COUNT(*) AS sessions,
             COALESCE(SUM(turn_count), 0) AS turns,
             COALESCE(SUM(event_count), 0) AS events,
             MAX(updated_at) AS latest_updated_at
      FROM sessions
      GROUP BY tool
      ORDER BY tool
    `).all();
    const byNote = db.prepare(`
      SELECT source, COUNT(*) AS notes, MAX(updated_at) AS latest_updated_at
      FROM notes
      GROUP BY source
      ORDER BY source
    `).all();
    const lastSync = db.prepare(`SELECT value FROM meta WHERE key = 'last_sync_iso'`).get()?.value || '';
    const mainBytes = getFileSize(cfg.dbPath);
    const walBytes = getFileSize(`${cfg.dbPath}-wal`);
    return {
      config_path: cfg.configPath || '(defaults)',
      db_path: cfg.dbPath,
      strict_repo: Boolean(cfg.strictRepo),
      default_repo: cfg.defaultRepo || '',
      db_size_mb: Number((mainBytes / (1024 * 1024)).toFixed(2)),
      wal_size_mb: Number((walBytes / (1024 * 1024)).toFixed(2)),
      last_sync_iso: lastSync,
      last_sync_action: syncRes,
      sessions_by_tool: byTool,
      notes_by_source: byNote,
    };
  } finally {
    db.close();
  }
}

function toolMemoryStatus(args = {}, cfg) {
  const forceSync = args.force_sync === true || args.force_sync === 'true';
  return getStatus(cfg, { forceSync });
}

function toolSessionsList(args = {}, cfg) {
  const scope = resolveRepoScope(args, cfg, 'sessions_list');
  const syncRes = ensureSynced(cfg, false);
  const limit = toInt(args.limit, 20, 1, 100);
  const tool = validateEnum('tool', args.tool, VALID_TOOLS);
  const where = [];
  const params = [];

  if (tool) { where.push('tool = ?'); params.push(tool); }
  if (scope.strict && !scope.crossRepo) {
    where.push('lower(repo) = lower(?)');
    params.push(scope.repo);
  } else if (scope.repo) {
    where.push('repo LIKE ?');
    params.push(`%${scope.repo}%`);
  }
  if (args.since) {
    const s = normalizeDateBound(String(args.since), false);
    if (!s) throw new Error(`Invalid since timestamp: ${args.since}`);
    where.push('updated_at >= ?');
    params.push(s);
  }
  if (args.until) {
    const u = normalizeDateBound(String(args.until), true);
    if (!u) throw new Error(`Invalid until timestamp: ${args.until}`);
    where.push('updated_at <= ?');
    params.push(u);
  }
  if (args.keyword) {
    where.push('(title LIKE ? OR preview LIKE ? OR cwd LIKE ?)');
    const kw = `%${String(args.keyword)}%`;
    params.push(kw, kw, kw);
  }
  if (args.cursor !== undefined && args.cursor !== null && args.cursor !== '') {
    if (typeof args.cursor !== 'string') throw new Error('Invalid cursor: must be a string');
    const cursor = decodeListCursor(args.cursor);
    where.push('(updated_at < ? OR (updated_at = ? AND session_uid > ?))');
    params.push(cursor.updatedAt, cursor.updatedAt, cursor.sessionUid);
  }

  const sql = `
    SELECT session_uid, tool, repo, title, started_at, updated_at, turn_count, event_count, preview
    FROM sessions
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY updated_at DESC, session_uid ASC
    LIMIT ?
  `;
  params.push(limit + 1);

  const db = openReadDb(cfg.dbPath);
  try {
    const fetched = db.prepare(sql).all(...params);
    const hasMore = fetched.length > limit;
    const rows = hasMore ? fetched.slice(0, limit) : fetched;
    const out = {
      count: rows.length,
      sessions: rows,
      next_cursor: hasMore && rows.length ? encodeListCursor(rows[rows.length - 1]) : null,
    };
    if (syncRes?.errors > 0 || syncRes?.error) out.sync_warning = syncRes;
    return out;
  } finally {
    db.close();
  }
}

function toolSessionsSearch(args = {}, cfg) {
  const scope = resolveRepoScope(args, cfg, 'sessions_search');
  const syncRes = ensureSynced(cfg, false);
  const terms = parseQueryTerms(args.query);
  if (!terms.length) throw new Error('query is required and must be non-empty');

  const limit = toInt(args.limit, 15, 1, 50);
  const tool = validateEnum('tool', args.tool, VALID_TOOLS);
  const role = validateEnum('role', args.role, VALID_ROLES);

  const longTerms = terms.filter((t) => charLen(t) >= 3);
  const shortTerms = terms.filter((t) => charLen(t) < 3);

  const baseWhere = [];
  const baseParams = [];

  if (tool) { baseWhere.push('s.tool = ?'); baseParams.push(tool); }
  if (scope.strict && !scope.crossRepo) {
    baseWhere.push('lower(s.repo) = lower(?)');
    baseParams.push(scope.repo);
  } else if (scope.repo) {
    baseWhere.push('s.repo LIKE ?');
    baseParams.push(`%${scope.repo}%`);
  }
  if (args.since) {
    const s = normalizeDateBound(String(args.since), false);
    if (!s) throw new Error(`Invalid since timestamp: ${args.since}`);
    baseWhere.push('e.created_at >= ?');
    baseParams.push(s);
  }
  if (role) { baseWhere.push('e.role = ?'); baseParams.push(role); }

  const db = openReadDb(cfg.dbPath);
  try {
    let rows = [];
    let scannedEvents = 0;
    let scanCapped = false;
    let shortIndexed = false;

    const shortTokens = shortTerms.map(shortTermToken);
    const shortViaIndex = shortTerms.length > 0
      && shortTokens.every(Boolean)
      && shortIndexReady(db, 'events_short_fts');

    if (longTerms.length > 0) {
      const where = [...baseWhere];
      const params = [...baseParams];
      const matchExpr = longTerms.map(escapeFtsPhrase).join(' AND ');
      const jsShortTerms = [];
      if (shortViaIndex) {
        where.push('e.id IN (SELECT rowid FROM events_short_fts WHERE events_short_fts MATCH ?)');
        params.push(shortTokens.map(escapeFtsPhrase).join(' AND '));
        shortIndexed = true;
      } else {
        for (const st of shortTerms) {
          if (hasNonAsciiCase(st)) {
            jsShortTerms.push(st.toLowerCase());
          } else if (hasCaseDistinction(st)) {
            where.push('(instr(lower(e.content), lower(?)) > 0 OR instr(lower(e.files_touched), lower(?)) > 0)');
            params.push(st, st);
          } else {
            where.push('(instr(e.content, ?) > 0 OR instr(e.files_touched, ?) > 0)');
            params.push(st, st);
          }
        }
      }
      const stmt = db.prepare(`
        SELECT e.session_uid, s.tool, s.repo, s.title, e.seq, e.role, e.created_at,
               e.content, e.files_touched, bm25(events_fts) AS rank
        FROM events_fts
        JOIN events e ON e.id = events_fts.rowid
        JOIN sessions s ON s.session_uid = e.session_uid
        WHERE events_fts MATCH ?
        ${where.length ? 'AND ' + where.join(' AND ') : ''}
        ORDER BY rank ASC, e.created_at DESC
        LIMIT ?
      `);
      if (jsShortTerms.length === 0) {
        rows = stmt.all(matchExpr, ...params, limit);
      } else {
        for (const r of stmt.iterate(matchExpr, ...params, MAX_SHORT_SCAN_EVENTS)) {
          const contentLow = r.content.toLowerCase();
          const filesLow = r.files_touched ? r.files_touched.toLowerCase() : '';
          if (jsShortTerms.every((st) => contentLow.includes(st) || (filesLow && filesLow.includes(st)))) {
            rows.push(r);
            if (rows.length >= limit) break;
          }
        }
      }
    } else if (shortViaIndex) {
      shortIndexed = true;
      const matchExpr = shortTokens.map(escapeFtsPhrase).join(' AND ');
      const stmt = db.prepare(`
        SELECT e.session_uid, s.tool, s.repo, s.title, e.seq, e.role, e.created_at,
               e.content, e.files_touched
        FROM events_short_fts
        JOIN events e ON e.id = events_short_fts.rowid
        JOIN sessions s ON s.session_uid = e.session_uid
        WHERE events_short_fts MATCH ?
        ${baseWhere.length ? 'AND ' + baseWhere.join(' AND ') : ''}
        ORDER BY e.created_at DESC
        LIMIT ?
      `);
      rows = stmt.all(matchExpr, ...baseParams, limit);
    } else {
      // Bounded streaming scan with SQL-level LIMIT (MAX_SHORT_SCAN_EVENTS + 1).
      // Ordering directly by e.created_at DESC lets SQLite walk idx_events_created without a temp B-tree
      // (empty timestamps '' naturally sort after ISO-8601 strings in DESC order).
      const matchers = shortTerms.map((st) => ({
        raw: st,
        lower: st.toLowerCase(),
        foldCase: hasCaseDistinction(st),
      }));
      const stmt = db.prepare(`
        SELECT e.session_uid, s.tool, s.repo, s.title, e.seq, e.role, e.created_at,
               e.content, e.files_touched
        FROM events e
        JOIN sessions s ON s.session_uid = e.session_uid
        ${baseWhere.length ? 'WHERE ' + baseWhere.join(' AND ') : ''}
        ORDER BY e.created_at DESC
        LIMIT ?
      `);
      for (const r of stmt.iterate(...baseParams, MAX_SHORT_SCAN_EVENTS + 1)) {
        if (scannedEvents >= MAX_SHORT_SCAN_EVENTS) {
          scanCapped = true;
          break;
        }
        scannedEvents += 1;
        let ok = true;
        for (const m of matchers) {
          if (m.foldCase) {
            if (!(r.content.toLowerCase().includes(m.lower) || (r.files_touched && r.files_touched.toLowerCase().includes(m.lower)))) {
              ok = false;
              break;
            }
          } else {
            if (!(r.content.includes(m.raw) || (r.files_touched && r.files_touched.includes(m.raw)))) {
              ok = false;
              break;
            }
          }
        }
        if (ok) {
          rows.push(r);
          if (rows.length >= limit) break;
        }
      }
    }

    const mode = longTerms.length > 0
      ? (shortIndexed ? 'fts5-trigram+bigram' : 'fts5-trigram')
      : (shortIndexed ? 'fts5-bigram' : 'short-term-scan');
    const out = {
      query: args.query,
      mode,
      count: rows.length,
      hits: rows.map((r) => ({
        session_uid: r.session_uid,
        tool: r.tool,
        repo: r.repo,
        title: r.title,
        seq: r.seq,
        role: r.role,
        created_at: r.created_at,
        snippet: buildSnippet(r.content, terms, 160),
        files_touched: r.files_touched ? r.files_touched.split('\n').slice(0, 5) : [],
      })),
    };
    if (longTerms.length === 0 && !shortIndexed) {
      out.scanned_events = scannedEvents;
      if (scanCapped) {
        out.scan_capped = true;
        out.hint = `Short-term (<3 char) query fell back to a bounded scan capped at latest ${MAX_SHORT_SCAN_EVENTS} events (term contains characters outside letters/digits, or the short index is not ready). Use >=3 char terms or narrow with tool/repo/since.`;
      }
    }
    if (syncRes?.errors > 0 || syncRes?.error) out.sync_warning = syncRes;
    return out;
  } finally {
    db.close();
  }
}

function toolSessionsRead(args = {}, cfg) {
  const scope = resolveRepoScope(args, cfg, 'sessions_read');
  ensureSynced(cfg, false);
  const sessionUid = String(args.session_uid || '').trim();
  if (!sessionUid) throw new Error('session_uid is required');

  const fromSeq = toInt(args.from_seq, 1, 1, 1000000);
  const requestedTo = toInt(args.to_seq, fromSeq + 19, fromSeq, 1000000);
  const toSeq = Math.min(requestedTo, fromSeq + 199);
  const maxChars = toInt(args.max_chars, 16000, 1000, 40000);

  const db = openReadDb(cfg.dbPath);
  try {
    const session = db.prepare(`
      SELECT session_uid, tool, repo, cwd, title, started_at, updated_at, turn_count, event_count, source_path
      FROM sessions WHERE session_uid = ?
    `).get(sessionUid);
    if (!session) throw new Error(`Session not found: ${sessionUid}`);
    if (scope.strict && !scope.crossRepo) {
      const sessRepo = String(session.repo || '').trim().toLowerCase();
      if (sessRepo !== scope.repo.toLowerCase()) {
        throw new Error(
          `Access denied in strict repo mode: session "${sessionUid}" belongs to repo "${session.repo || '(none)'}", active repo is "${scope.repo}". Pass cross_repo=true to override.`
        );
      }
    }

    const rows = db.prepare(`
      SELECT seq, role, event_type, created_at, content, tool_names, files_touched
      FROM events
      WHERE session_uid = ? AND seq BETWEEN ? AND ?
      ORDER BY seq ASC
    `).all(sessionUid, fromSeq, toSeq);

    const outEvents = [];
    let usedChars = 0;
    let truncated = requestedTo > toSeq;
    for (const r of rows) {
      const remaining = maxChars - usedChars;
      if (remaining <= 100) { truncated = true; break; }
      let content = r.content;
      if (content.length > remaining) {
        content = safeSliceStart(content, remaining - 30) + '...[truncated]';
        truncated = true;
      }
      usedChars += content.length;
      outEvents.push({
        seq: r.seq, role: r.role, event_type: r.event_type,
        created_at: r.created_at, tool_names: r.tool_names, content,
      });
    }

    return {
      session,
      window: { from_seq: fromSeq, to_seq: toSeq, returned: outEvents.length, truncated },
      events: outEvents,
    };
  } finally {
    db.close();
  }
}

function toolNotesSearch(args = {}, cfg) {
  const scope = resolveRepoScope(args, cfg, 'notes_search');
  const includeGlobal = parseBoolArg(args.include_global, true);
  const syncRes = ensureSynced(cfg, false);
  const limit = toInt(args.limit, 15, 1, 50);
  const source = validateSource(args.source);
  const terms = parseQueryTerms(args.query || '');
  const longTerms = terms.filter((t) => charLen(t) >= 3);
  const shortTerms = terms.filter((t) => charLen(t) < 3);

  const baseWhere = [];
  const baseParams = [];
  if (source) { baseWhere.push('n.source = ?'); baseParams.push(source); }
  if (scope.strict && !scope.crossRepo) {
    if (includeGlobal) {
      baseWhere.push("(lower(n.repo) = lower(?) OR n.repo = '' OR lower(n.repo) = 'global')");
      baseParams.push(scope.repo);
    } else {
      baseWhere.push('lower(n.repo) = lower(?)');
      baseParams.push(scope.repo);
    }
  } else if (scope.repo) {
    baseWhere.push('n.repo LIKE ?');
    baseParams.push(`%${scope.repo}%`);
  }

  const db = openReadDb(cfg.dbPath);
  try {
    let rows = [];
    const shortTokens = shortTerms.map(shortTermToken);
    const shortViaIndex = shortTerms.length > 0
      && shortTokens.every(Boolean)
      && shortIndexReady(db, 'notes_short_fts');

    if (longTerms.length > 0) {
      const where = [...baseWhere];
      const params = [...baseParams];
      const jsShortTerms = [];
      if (shortViaIndex) {
        where.push('n.id IN (SELECT rowid FROM notes_short_fts WHERE notes_short_fts MATCH ?)');
        params.push(shortTokens.map(escapeFtsPhrase).join(' AND '));
      } else {
        for (const st of shortTerms) {
          if (hasNonAsciiCase(st)) {
            jsShortTerms.push(st.toLowerCase());
          } else if (hasCaseDistinction(st)) {
            where.push('(instr(lower(n.title), lower(?)) > 0 OR instr(lower(n.content), lower(?)) > 0)');
            params.push(st, st);
          } else {
            where.push('(instr(n.title, ?) > 0 OR instr(n.content, ?) > 0)');
            params.push(st, st);
          }
        }
      }
      const sqlLimit = jsShortTerms.length === 0 ? limit : MAX_SHORT_SCAN_EVENTS;
      const stmt = db.prepare(`
        SELECT n.note_uid, n.source, n.title, n.repo, n.file_path, n.updated_at, n.truncated, n.content
        FROM notes_fts
        JOIN notes n ON n.id = notes_fts.rowid
        WHERE notes_fts MATCH ?
        ${where.length ? 'AND ' + where.join(' AND ') : ''}
        ORDER BY bm25(notes_fts) ASC, n.updated_at DESC
        LIMIT ?
      `);
      const bindArgs = [longTerms.map(escapeFtsPhrase).join(' AND '), ...params, sqlLimit];
      if (jsShortTerms.length === 0) {
        rows = stmt.all(...bindArgs);
      } else {
        for (const r of stmt.iterate(...bindArgs)) {
          const titleLow = (r.title || '').toLowerCase();
          const contentLow = (r.content || '').toLowerCase();
          if (jsShortTerms.every((st) => titleLow.includes(st) || contentLow.includes(st))) {
            rows.push(r);
            if (rows.length >= limit) break;
          }
        }
      }
    } else if (shortViaIndex) {
      const stmt = db.prepare(`
        SELECT n.note_uid, n.source, n.title, n.repo, n.file_path, n.updated_at, n.truncated, n.content
        FROM notes_short_fts
        JOIN notes n ON n.id = notes_short_fts.rowid
        WHERE notes_short_fts MATCH ?
        ${baseWhere.length ? 'AND ' + baseWhere.join(' AND ') : ''}
        ORDER BY n.updated_at DESC
        LIMIT ?
      `);
      rows = stmt.all(shortTokens.map(escapeFtsPhrase).join(' AND '), ...baseParams, limit);
    } else {
      const where = [...baseWhere];
      const params = [...baseParams];
      const jsShortTerms = [];
      for (const st of shortTerms) {
        if (hasNonAsciiCase(st)) {
          jsShortTerms.push(st.toLowerCase());
        } else if (hasCaseDistinction(st)) {
          where.push('(instr(lower(n.title), lower(?)) > 0 OR instr(lower(n.content), lower(?)) > 0)');
          params.push(st, st);
        } else {
          where.push('(instr(n.title, ?) > 0 OR instr(n.content, ?) > 0)');
          params.push(st, st);
        }
      }
      const sqlLimit = jsShortTerms.length === 0 ? limit : MAX_SHORT_SCAN_EVENTS;
      const stmt = db.prepare(`
        SELECT n.note_uid, n.source, n.title, n.repo, n.file_path, n.updated_at, n.truncated, n.content
        FROM notes n
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY n.updated_at DESC
        LIMIT ?
      `);
      const bindArgs = [...params, sqlLimit];
      if (jsShortTerms.length === 0) {
        rows = stmt.all(...bindArgs);
      } else {
        for (const r of stmt.iterate(...bindArgs)) {
          const titleLow = (r.title || '').toLowerCase();
          const contentLow = (r.content || '').toLowerCase();
          if (jsShortTerms.every((st) => titleLow.includes(st) || contentLow.includes(st))) {
            rows.push(r);
            if (rows.length >= limit) break;
          }
        }
      }
    }

    const out = {
      count: rows.length,
      notes: rows.map((r) => ({
        note_uid: r.note_uid,
        source: r.source,
        title: r.title,
        repo: r.repo,
        file_path: r.file_path,
        updated_at: r.updated_at,
        content_truncated: Boolean(r.truncated),
        match_line: terms.length ? firstMatchLine(r.content, terms, { truncated: Boolean(r.truncated) }) : null,
        snippet: terms.length ? buildSnippet(r.content, terms, 220) : safeSliceStart(r.content, 320),
      })),
    };
    if (syncRes?.errors > 0 || syncRes?.error) out.sync_warning = syncRes;
    return out;
  } finally {
    db.close();
  }
}

function toolNoteRead(args = {}, cfg) {
  const scope = resolveRepoScope(args, cfg, 'note_read');
  const includeGlobal = parseBoolArg(args.include_global, true);
  ensureSynced(cfg, false);
  const filePath = String(args.file_path || '').trim();
  if (!filePath) throw new Error('file_path is required');

  const db = openReadDb(cfg.dbPath);
  let meta;
  try {
    const pathPredicate = process.platform === 'win32' ? 'lower(file_path) = lower(?)' : 'file_path = ?';
    meta = db.prepare(`
      SELECT note_uid, source, title, repo, file_path, updated_at
      FROM notes
      WHERE ${pathPredicate}
      LIMIT 1
    `).get(filePath);
  } finally {
    db.close();
  }
  if (!meta) {
    throw new Error(`Note not found in indexed knowledge base: ${filePath}. Call notes_search first to get an indexed file_path.`);
  }
  if (scope.strict && !scope.crossRepo) {
    const noteRepo = String(meta.repo || '').trim().toLowerCase();
    if (isGlobalNoteRepo(noteRepo)) {
      if (!includeGlobal) {
        throw new Error(
          `Access denied in strict repo mode: note "${meta.file_path}" is global/unscoped and include_global=false. Pass include_global=true or cross_repo=true to override.`
        );
      }
    } else if (noteRepo !== scope.repo.toLowerCase()) {
      throw new Error(
        `Access denied in strict repo mode: note "${meta.file_path}" belongs to repo "${meta.repo}", active repo is "${scope.repo}". Pass cross_repo=true to override.`
      );
    }
  }

  let lst;
  try { lst = fs.lstatSync(meta.file_path); } catch {
    throw new Error(`Note file no longer exists on disk: ${meta.file_path}`);
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Refused to read non-regular file or symlink: ${meta.file_path}`);
  }
  if (lst.size > MAX_NOTE_FILE_BYTES) {
    throw new Error(`Note file exceeds ${MAX_NOTE_FILE_BYTES} bytes safety limit: ${meta.file_path}`);
  }
  const realPath = normalizePathKey(fs.realpathSync.native(meta.file_path));
  if (!isUnderAllowedNoteRoots(realPath, cfg)) {
    throw new Error('Access denied: file resolves outside allowed knowledge base roots');
  }

  // Slice lines BEFORE redacting so line numbers remain faithful and large files only redact the requested window
  const raw = fs.readFileSync(meta.file_path, 'utf8');
  const lines = raw.split(/\r?\n/);
  const totalLines = lines.length;
  const startLine = toInt(args.start_line, 1, 1, Math.max(1, totalLines));
  const requestedEnd = toInt(args.end_line, startLine + 199, startLine, Math.max(startLine, totalLines));
  const endLine = Math.min(totalLines, requestedEnd, startLine + 499);
  const maxChars = toInt(args.max_chars, 20000, 1000, 40000);

  let content = redactSecrets(lines.slice(startLine - 1, endLine).join('\n'));
  let truncated = endLine < totalLines;
  if (content.length > maxChars) {
    content = safeSliceStart(content, maxChars - 30) + '\n...[truncated]';
    truncated = true;
  }

  return {
    source: meta.source,
    title: meta.title,
    repo: meta.repo,
    file_path: meta.file_path,
    updated_at: meta.updated_at,
    total_lines: totalLines,
    range: { start_line: startLine, end_line: endLine, truncated },
    content,
  };
}

function stripSqlCommentsAndStrings(sql) {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      out += ' ';
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
    } else if (ch === '\'' || ch === '"') {
      const q = ch;
      i++;
      while (i < sql.length) {
        if (sql[i] === q && sql[i + 1] === q) { i += 2; continue; }
        if (sql[i] === q) { i++; break; }
        i++;
      }
      out += ' \'\' ';
    } else {
      out += ch;
      i++;
    }
  }
  return out.trim();
}

function validateReadOnlySql(sql) {
  const sanitized = stripSqlCommentsAndStrings(sql);
  if (!sanitized) throw new Error('sql is required');

  const noTrailingSemi = sanitized.replace(/;\s*$/, '');
  if (noTrailingSemi.includes(';')) {
    throw new Error('Multi-statement SQL is forbidden in read-only sessions_query');
  }

  const verb = noTrailingSemi.split(/\s+/)[0]?.toUpperCase() || '';
  if (!['SELECT', 'WITH', 'EXPLAIN', 'PRAGMA'].includes(verb)) {
    throw new Error(`Read-only queries only (SELECT/WITH/EXPLAIN/PRAGMA). Rejected verb: ${verb}`);
  }

  if (verb === 'PRAGMA') {
    if (noTrailingSemi.includes('=')) {
      throw new Error('Read-only PRAGMA only (assignments rejected)');
    }
    const m = noTrailingSemi.match(/^PRAGMA\s+(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([^)]*)\))?$/i);
    if (!m) throw new Error('Invalid PRAGMA syntax');
    const pragmaName = m[1].toLowerCase();
    if (!ALLOWED_PRAGMAS.has(pragmaName)) {
      throw new Error(`PRAGMA "${pragmaName}" is not in the read-only allowlist`);
    }
    const infoPragmas = new Set(['table_info', 'index_list', 'index_info', 'foreign_key_list']);
    if (m[2] !== undefined && !infoPragmas.has(pragmaName)) {
      throw new Error(`PRAGMA "${pragmaName}(...)" setter form is forbidden`);
    }
    return;
  }

  if (/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|ATTACH|DETACH|VACUUM|REINDEX|LOAD_EXTENSION|PRAGMA|RANDOMBLOB|ZEROBLOB)\b/i.test(noTrailingSemi)) {
    throw new Error('Write/DDL/PRAGMA/blob-allocation keywords are forbidden in read-only sessions_query');
  }
  if (/\bREPLACE\s+INTO\b/i.test(noTrailingSemi)) {
    throw new Error('REPLACE INTO is forbidden in read-only sessions_query');
  }
}

function toolSessionsQuery(args = {}, cfg) {
  if (cfg.strictRepo && !cfg.allowQueryInStrictRepo) {
    throw new Error(
      'sessions_query is disabled in strict repo mode to prevent bypassing repo isolation. Set LOCAL_MEMORY_ALLOW_QUERY_IN_STRICT_REPO=1 (or allowQueryInStrictRepo: true) to opt in.'
    );
  }
  ensureSynced(cfg, false);
  const sql = String(args.sql || '').trim();
  if (!sql) throw new Error('sql is required');
  validateReadOnlySql(sql);

  const maxRows = toInt(args.max_rows, 50, 1, 200);
  const db = openReadDb(cfg.dbPath);
  try {
    const stmt = db.prepare(sql);
    const boundedRows = [];
    let accChars = 0;
    let hasMore = false;
    let charTruncated = false;

    for (const row of stmt.iterate()) {
      if (boundedRows.length >= maxRows) { hasMore = true; break; }
      const s = JSON.stringify(row);
      if (accChars + s.length > 24000) {
        if (boundedRows.length === 0) {
          // Bound even an oversized single first row by clipping long string fields
          const clipped = {};
          for (const [k, v] of Object.entries(row)) {
            clipped[k] = typeof v === 'string' && v.length > 4000 ? safeSliceStart(v, 4000) + '...[truncated]' : v;
          }
          boundedRows.push(clipped);
        }
        charTruncated = true;
        hasMore = true;
        break;
      }
      boundedRows.push(row);
      accChars += s.length;
    }

    return {
      returned_rows: boundedRows.length,
      has_more: hasMore,
      truncated: hasMore || charTruncated,
      rows: boundedRows,
    };
  } finally {
    db.close();
  }
}

// readOnlyHint is false because every tool lazily syncs the local SQLite index (writes + prunes stale cache rows);
// source logs, notes and KB files are still opened read-only and never modified.
const TOOLS = [
  {
    name: 'memory_status',
    description: 'Show sync status, database size, and session/event/note counts across all enabled local coding agents and configured Markdown/Obsidian knowledge bases.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        force_sync: { type: 'boolean', description: 'Force an immediate incremental sync before reporting status.' },
      },
    },
  },
  {
    name: 'sessions_list',
    description: 'List recent sessions across local coding agents (Claude Code, Codex, Antigravity, Qoder, DSH, WorkBuddy, Cursor) with titles, repos, timestamps, turn counts, and previews. Paginate with the returned next_cursor.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', enum: DEFAULT_TOOLS, description: 'Filter by coding agent.' },
        repo: { type: 'string', description: 'Filter by repository name (exact case-insensitive match when strict repo mode is enabled; substring otherwise).' },
        cross_repo: { type: 'boolean', description: 'Explicitly allow listing sessions across all repositories when strict repo mode is enabled.' },
        since: { type: 'string', description: 'ISO timestamp or YYYY-MM-DD lower bound.' },
        until: { type: 'string', description: 'ISO timestamp or YYYY-MM-DD upper bound (inclusive of the full day).' },
        keyword: { type: 'string', description: 'Filter titles/previews/cwd by substring.' },
        limit: { type: 'integer', description: 'Max sessions to return (default 20, max 100).' },
        cursor: { type: 'string', description: 'Opaque next_cursor from a previous sessions_list response to continue paging.' },
      },
    },
  },
  {
    name: 'sessions_search',
    description: 'Full-text search across immutable raw session event logs of all enabled local coding agents (CJK & Latin supported via SQLite FTS5 trigram + 1-2 char bigram index, bounded scan fallback for symbols). Returns high-signal snippets with session_uid and seq pointers for follow-up via sessions_read.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Search keywords (space-separated AND terms, CJK or English).' },
        tool: { type: 'string', enum: DEFAULT_TOOLS, description: 'Filter by coding agent.' },
        repo: { type: 'string', description: 'Filter by repository name (exact case-insensitive match when strict repo mode is enabled; substring otherwise).' },
        cross_repo: { type: 'boolean', description: 'Explicitly allow searching across all repositories when strict repo mode is enabled.' },
        since: { type: 'string', description: 'ISO timestamp or YYYY-MM-DD lower bound.' },
        role: { type: 'string', enum: ['user', 'assistant', 'tool', 'summary'], description: 'Filter by event role.' },
        limit: { type: 'integer', description: 'Max hits (default 15, max 50).' },
      },
    },
  },
  {
    name: 'sessions_read',
    description: 'Read verbatim turns/events from a specific session by session_uid and seq range (from_seq..to_seq). Use after sessions_search or sessions_list to inspect exact original wording and decisions.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['session_uid'],
      properties: {
        session_uid: { type: 'string', description: 'Exact session_uid returned by sessions_list or sessions_search.' },
        repo: { type: 'string', description: 'Active repository name when strict repo mode is enabled without LOCAL_MEMORY_DEFAULT_REPO.' },
        cross_repo: { type: 'boolean', description: 'Explicitly allow reading a session from another repository when strict repo mode is enabled.' },
        from_seq: { type: 'integer', description: 'Start event seq (1-based, default 1).' },
        to_seq: { type: 'integer', description: 'End event seq inclusive (default from_seq + 19, max window 200).' },
        max_chars: { type: 'integer', description: 'Max total characters to return (default 16000, max 40000).' },
      },
    },
  },
  {
    name: 'notes_search',
    description: 'Search configured Markdown/Obsidian Knowledge Bases (domain concepts, repo wikis, architecture docs, policies, personal notes) and tool memory files. Call proactively when a task involves domain concepts, project architecture/pitfalls, or prior notes. Returns note_uid and match_line for precise note_read citations.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional keywords (space-separated AND terms; omit to list latest notes).' },
        source: { type: 'string', description: 'Optional source tag filter configured in config.json (e.g. kb-distilled, kb-repo-wiki, qoder-memory).' },
        repo: { type: 'string', description: 'Filter by repository name (exact case-insensitive match when strict repo mode is enabled; substring otherwise).' },
        include_global: { type: 'boolean', description: 'In strict repo mode, also include unscoped/global knowledge-base notes (default true).' },
        cross_repo: { type: 'boolean', description: 'Explicitly allow searching notes across all repositories when strict repo mode is enabled.' },
        limit: { type: 'integer', description: 'Max notes (default 15, max 50).' },
      },
    },
  },
  {
    name: 'note_read',
    description: 'Read verbatim lines of an indexed Markdown note from configured Knowledge Bases or tool memories by file_path (returned by notes_search). Enforces symlink and root-directory sandboxing.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['file_path'],
      properties: {
        file_path: { type: 'string', description: 'Exact file_path returned by notes_search.' },
        repo: { type: 'string', description: 'Active repository name when strict repo mode is enabled without LOCAL_MEMORY_DEFAULT_REPO.' },
        include_global: { type: 'boolean', description: 'In strict repo mode, allow reading unscoped/global knowledge-base notes (default true).' },
        cross_repo: { type: 'boolean', description: 'Explicitly allow reading a note belonging to another repository when strict repo mode is enabled.' },
        start_line: { type: 'integer', description: '1-based start line (default 1).' },
        end_line: { type: 'integer', description: '1-based end line inclusive (default start_line + 199, max window 500).' },
        max_chars: { type: 'integer', description: 'Max characters to return (default 20000, max 40000).' },
      },
    },
  },
  {
    name: 'sessions_query',
    description: 'Execute a bounded read-only SQL query against the local SQLite database. Streams at most max_rows (<=200) without full-table materialization. Tables: sessions, events, events_fts, notes, notes_fts.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['sql'],
      properties: {
        sql: { type: 'string', description: 'Read-only SQL (SELECT / WITH / EXPLAIN / allowlisted read-only PRAGMA).' },
        max_rows: { type: 'integer', description: 'Max rows to return (default 50, max 200).' },
      },
    },
  },
];

const HANDLERS = {
  memory_status: toolMemoryStatus,
  sessions_list: toolSessionsList,
  sessions_search: toolSessionsSearch,
  sessions_read: toolSessionsRead,
  notes_search: toolNotesSearch,
  note_read: toolNoteRead,
  sessions_query: toolSessionsQuery,
};

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

export function startMcpServer(explicitConfigPath = '') {
  const cfg = loadConfig(explicitConfigPath);

  function handleRequest(req) {
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }

    const { id, method, params } = req;
    if (id === undefined || id === null) return;
    if (req.jsonrpc !== '2.0' || typeof method !== 'string') {
      send({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }

    try {
      if (method === 'initialize') {
        const clientVer = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
        const negotiated = SUPPORTED_PROTOCOLS.includes(clientVer) ? clientVer : SUPPORTED_PROTOCOLS[0];
        send({
          jsonrpc: '2.0',
          id,
          result: { protocolVersion: negotiated, capabilities: { tools: {} }, serverInfo: SERVER_INFO },
        });
        return;
      }

      if (method === 'ping') {
        send({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'tools/list') {
        send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        return;
      }

      if (method === 'tools/call') {
        const name = params?.name;
        const args = params?.arguments === undefined ? {} : params.arguments;
        if (typeof name !== 'string' || typeof args !== 'object' || args === null || Array.isArray(args)) {
          send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: name and object arguments required' } });
          return;
        }
        const fn = HANDLERS[name];
        if (!fn) {
          send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } });
          return;
        }
        try {
          const result = fn(args, cfg);
          send({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: false },
          });
        } catch (toolErr) {
          send({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: `Error: ${toolErr.message}` }], isError: true },
          });
        }
        return;
      }

      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (err) {
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: err.message || 'Internal error' } });
    }
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const shutdown = () => {
    try { rl.close(); } catch {}
    process.exitCode = 0;
  };
  process.stdout.on('error', (err) => {
    if (err?.code === 'EPIPE') process.exit(0);
  });
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try { req = JSON.parse(trimmed); } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    handleRequest(req);
  });

  rl.on('close', () => {
    process.exitCode = 0;
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  startMcpServer();
}
