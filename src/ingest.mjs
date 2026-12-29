// Incremental 7-agent + configurable Markdown/Obsidian KB sync orchestrator.
// Agent-specific log parsers live in ./adapters/*.mjs; this module coordinates locking,
// byte-offset tail-append fast paths, note ingestion, stale reclamation, and FTS5 indexing.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadConfig, DEFAULT_NOTE_MAX_CHARS } from './config.mjs';
import { openWriteDb, openReadDb, ensureDbDir, SCHEMA_VERSION } from './schema.mjs';
import { buildShortTokens } from './short-index.mjs';
import {
  MAX_NOTE_FILE_BYTES,
  redactSecrets,
  clipText,
  inferRepo,
  toIsoTime,
  maxIso,
  normalizePathKey,
} from './redact.mjs';
import {
  safeLstat,
  pathHash8,
  matchesHeadHash,
  computeTailHash,
  readJsonlRange,
  findLastAssistant,
} from './adapters/common.mjs';
import { discoverSessionSources } from './adapters/index.mjs';

export { decodeMultiFrameZstd, MAX_ZSTD_DECOMPRESSED_BYTES } from './adapters/dsh.mjs';

const STALE_LOCK_MS = 120000;

export function getAllowedNoteRoots(cfg = loadConfig()) {
  const roots = [];
  for (const kb of cfg.knowledgeBases || []) {
    if (kb.path) roots.push(kb.path);
  }
  for (const d of cfg.extraNoteDirs || []) {
    if (d.path) roots.push(d.path);
  }
  for (const f of cfg.extraNoteFiles || []) {
    if (f.path) roots.push(f.path);
  }
  for (const tool of cfg.enabledTools || []) {
    const tp = cfg.toolPaths?.[tool];
    if (!tp) continue;
    for (const d of tp.noteDirs || []) roots.push(d);
    for (const f of tp.noteFiles || []) roots.push(f);
  }
  return roots;
}

function acquireSyncLock(dbPath) {
  ensureDbDir(dbPath);
  const lockPath = `${dbPath}.sync.lock`;
  const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now(), token }));
      fs.closeSync(fd);
      return { lockPath, token };
    } catch (err) {
      if (err.code !== 'EEXIST') return null;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      return null;
    }
  }
  return null;
}

function releaseSyncLock(lock) {
  if (!lock?.lockPath) return;
  try {
    const content = JSON.parse(fs.readFileSync(lock.lockPath, 'utf8'));
    if (content?.token === lock.token) {
      fs.unlinkSync(lock.lockPath);
    }
  } catch {}
}

function classifyKbNoteSource(kb, relPath) {
  const norm = relPath.replace(/\\/g, '/').trim().toLowerCase();
  for (const rule of kb.rules || []) {
    if (norm.startsWith(rule.prefix.toLowerCase())) return rule.source;
  }
  return kb.defaultSource || 'kb-note';
}

function discoverNoteSources(cfg) {
  const notes = [];
  const failedSources = new Set();
  const warnings = [];
  const seenKeys = new Set();
  const defaultMaxChars = cfg.noteMaxChars || DEFAULT_NOTE_MAX_CHARS;

  const pushNote = (entry) => {
    if (entry.stat.size > MAX_NOTE_FILE_BYTES) {
      warnings.push(`note_too_large:${entry.filePath}`);
      return;
    }
    const key = `${entry.source}:${normalizePathKey(entry.filePath)}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    notes.push({ maxChars: defaultMaxChars, ...entry });
  };

  const addDir = (dir, source) => {
    if (!dir || !fs.existsSync(dir)) {
      failedSources.add(source);
      return;
    }
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { failedSources.add(source); return; }
    for (const e of entries) {
      if (!e.isFile() || !/\.(md|markdown)$/i.test(e.name)) continue;
      const p = path.join(dir, e.name);
      const st = safeLstat(p);
      if (st && st.isFile() && st.size > 0) pushNote({ source, filePath: p, stat: st });
    }
  };

  const addFile = (p, source) => {
    if (!p) return;
    const base = path.basename(p).toLowerCase();
    if (!/\.(md|markdown)$/i.test(base) || base === 'config.json' || base.startsWith('.env')) return;
    const st = safeLstat(p);
    if (st && st.isFile() && st.size > 0) pushNote({ source, filePath: p, stat: st });
  };

  for (const tool of cfg.enabledTools || []) {
    const tp = cfg.toolPaths?.[tool];
    if (!tp) continue;
    const srcName = `${tool}-memory`;
    for (const d of tp.noteDirs || []) {
      if (fs.existsSync(d)) addDir(d, srcName);
    }
    for (const f of tp.noteFiles || []) addFile(f, srcName);
  }

  for (const d of cfg.extraNoteDirs || []) addDir(d.path, d.source);
  for (const f of cfg.extraNoteFiles || []) addFile(f.path, f.source);

  for (const kb of cfg.knowledgeBases || []) {
    const allKbSources = [kb.defaultSource, ...(kb.rules || []).map((r) => r.source)];
    if (!kb.path || !fs.existsSync(kb.path)) {
      for (const s of allKbSources) failedSources.add(s);
      continue;
    }
    const skipDirs = new Set(kb.skipDirs || []);
    const skipNameParts = kb.skipFilenameContains || [];
    const walkKb = (dir) => {
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        for (const s of allKbSources) failedSources.add(s);
        return;
      }
      for (const e of entries) {
        if (skipDirs.has(e.name)) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          walkKb(p);
        } else if (e.isFile() && /\.(md|markdown)$/i.test(e.name)) {
          if (skipNameParts.some((kw) => kw && e.name.includes(kw))) continue;
          const rel = path.relative(kb.path, p);
          const st = safeLstat(p);
          if (st && st.isFile() && st.size > 0) {
            pushNote({
              source: classifyKbNoteSource(kb, rel),
              filePath: p,
              relPath: rel,
              stat: st,
              maxChars: kb.maxChars || defaultMaxChars,
            });
          }
        }
      }
    };
    walkKb(kb.path);
  }

  return { notes, failedSources, warnings };
}

export function isSyncFresh(dbPath, maxAgeMs = 20000) {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return false;
  if (!dbPath || !fs.existsSync(dbPath)) return false;
  let db;
  try {
    db = openReadDb(dbPath);
    const ver = Number(db.prepare(`PRAGMA user_version;`).get()?.user_version || 0);
    if (ver < SCHEMA_VERSION) return false;
    const row = db.prepare(`SELECT value FROM meta WHERE key = 'last_sync_ms'`).get();
    if (!row) return false;
    return Date.now() - Number(row.value) < maxAgeMs;
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch {}
  }
}

export function syncAll({ config = null, dbPath = null, full = false, maxAgeMs = 0 } = {}) {
  const t0 = Date.now();
  const cfg = config || loadConfig();
  const targetDb = dbPath || cfg.dbPath;

  if (!full && isSyncFresh(targetDb, maxAgeMs)) {
    return { skipped: true, reason: 'fresh', elapsedMs: Date.now() - t0 };
  }

  const lock = acquireSyncLock(targetDb);
  if (!lock) {
    return { skipped: true, reason: 'locked', elapsedMs: Date.now() - t0 };
  }

  let db = null;
  try {
    db = openWriteDb(targetDb);
    if (!full && Number.isFinite(maxAgeMs) && maxAgeMs > 0) {
      const row = db.prepare(`SELECT value FROM meta WHERE key = 'last_sync_ms'`).get();
      if (row && Date.now() - Number(row.value) < maxAgeMs) {
        return { skipped: true, reason: 'fresh_after_lock', elapsedMs: Date.now() - t0 };
      }
    }

    const existingBySourceKey = new Map();
    const existingUidToSourceKey = new Map();
    for (const row of db.prepare(`
      SELECT session_uid, tool, repo, cwd, title, preview, updated_at, turn_count, event_count,
             source_path, source_key, file_mtime_ms, file_size, byte_offset, last_seq, head_hash, tail_hash
      FROM sessions
    `).all()) {
      const key = row.source_key || normalizePathKey(row.source_path);
      existingBySourceKey.set(key, row);
      existingUidToSourceKey.set(row.session_uid, key);
    }

    const upsertSession = db.prepare(`
      INSERT INTO sessions (
        session_uid, tool, raw_id, repo, cwd, title, preview,
        started_at, updated_at, turn_count, event_count,
        source_path, source_key, file_mtime_ms, file_size,
        byte_offset, last_seq, head_hash, tail_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_uid) DO UPDATE SET
        repo=excluded.repo, cwd=excluded.cwd, title=excluded.title, preview=excluded.preview,
        started_at=excluded.started_at, updated_at=excluded.updated_at,
        turn_count=excluded.turn_count, event_count=excluded.event_count,
        source_path=excluded.source_path, source_key=excluded.source_key,
        file_mtime_ms=excluded.file_mtime_ms, file_size=excluded.file_size,
        byte_offset=excluded.byte_offset, last_seq=excluded.last_seq,
        head_hash=excluded.head_hash, tail_hash=excluded.tail_hash
    `);
    const updateSessionTail = db.prepare(`
      UPDATE sessions SET
        repo=?, cwd=?, title=?, preview=?, updated_at=?, turn_count=?, event_count=?,
        file_mtime_ms=?, file_size=?, byte_offset=?, last_seq=?, tail_hash=?
      WHERE session_uid = ?
    `);
    const deleteSession = db.prepare(`DELETE FROM sessions WHERE session_uid = ?`);
    const deleteEvents = db.prepare(`DELETE FROM events WHERE session_uid = ?`);
    const deleteEventShortBySession = db.prepare(
      `DELETE FROM events_short_fts WHERE rowid IN (SELECT id FROM events WHERE session_uid = ?)`
    );
    const deleteEventsWithShort = (sessionUid) => {
      deleteEventShortBySession.run(sessionUid);
      deleteEvents.run(sessionUid);
    };
    const insertEvent = db.prepare(`
      INSERT INTO events (session_uid, seq, role, event_type, created_at, content, tool_names, files_touched)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertEventShort = db.prepare(`INSERT INTO events_short_fts(rowid, tokens) VALUES (?, ?)`);

    const { sources, failedTools } = discoverSessionSources(cfg);
    const activeSourceKeys = new Set();
    const claimedUids = new Set();
    const liveUids = new Set();
    let updatedSessions = 0;
    let tailAppendedSessions = 0;
    let skippedSessions = 0;
    let deletedSessions = 0;
    let insertedEvents = 0;
    let errors = 0;
    const warnings = [];

    for (const src of sources) {
      activeSourceKeys.add(src.sourceKey);
      const mtime = Math.floor(src.stat.mtimeMs);
      const prev = existingBySourceKey.get(src.sourceKey);
      if (!full && prev && prev.file_mtime_ms === mtime && prev.file_size === src.stat.size) {
        claimedUids.add(prev.session_uid);
        liveUids.add(prev.session_uid);
        skippedSessions += 1;
        continue;
      }

      // Fast path: O(delta) byte-offset tail append for append-only JSONL logs.
      // Head + pre-cursor 4 KB anchors catch truncation, rotation, and boundary rewrites in O(1); run sync --full for arbitrary interior edits.
      if (
        !full &&
        prev &&
        src.supportsTail &&
        prev.byte_offset > 0 &&
        prev.byte_offset < src.stat.size &&
        prev.head_hash &&
        prev.tail_hash &&
        !src.hasCollision
      ) {
        try {
          if (
            matchesHeadHash(src.filePath, prev.head_hash) &&
            computeTailHash(src.filePath, prev.byte_offset) === prev.tail_hash
          ) {
            const { lines, nextOffset } = readJsonlRange(src.filePath, prev.byte_offset, src.stat.size);
            const delta = src.lineParser(lines, prev.last_seq || prev.event_count || 0);
            const isFallbackTitle = !prev.title || prev.title === src.rawId;
            const newTitle = (isFallbackTitle && delta.title) ? delta.title : (prev.title || delta.title || src.rawId);
            const newCwd = prev.cwd || delta.cwd || '';
            const deltaTouched = delta.events.map((e) => e.files_touched).filter(Boolean).join(' ');
            const newRepo = prev.repo || inferRepo(newCwd || (deltaTouched ? path.dirname(deltaTouched.split(/\s+/)[0]) : ''), deltaTouched, cfg);
            const newUpdated = maxIso(prev.updated_at, delta.updatedAt) || toIsoTime(src.stat.mtimeMs);
            const lastNewAsst = findLastAssistant(delta.events);
            let newPreview = prev.preview;
            if (lastNewAsst) {
              newPreview = `${newTitle} | ${lastNewAsst.content.replace(/\s+/g, ' ').slice(0, 160)}`.slice(0, 320);
            } else if (newTitle !== prev.title && prev.preview?.startsWith(prev.title)) {
              newPreview = `${newTitle}${prev.preview.slice(prev.title.length)}`.slice(0, 320);
            }
            const nextTailHash = computeTailHash(src.filePath, nextOffset);

            let passInserted = 0;
            db.exec('BEGIN');
            for (const ev of delta.events) {
              const inserted = insertEvent.run(
                prev.session_uid, ev.seq, ev.role, ev.event_type,
                ev.created_at, ev.content, ev.tool_names, ev.files_touched
              );
              const evTokens = buildShortTokens(ev.content, ev.files_touched);
              if (evTokens) insertEventShort.run(inserted.lastInsertRowid, evTokens);
              passInserted += 1;
            }
            updateSessionTail.run(
              newRepo, newCwd, newTitle, newPreview, newUpdated,
              (prev.turn_count || 0) + delta.turnCount,
              (prev.event_count || 0) + delta.events.length,
              mtime, src.stat.size, nextOffset, delta.lastSeq, nextTailHash,
              prev.session_uid
            );
            db.exec('COMMIT');
            insertedEvents += passInserted;
            claimedUids.add(prev.session_uid);
            liveUids.add(prev.session_uid);
            tailAppendedSessions += 1;
            updatedSessions += 1;
            continue;
          }
        } catch {
          try { db.exec('ROLLBACK'); } catch {}
          // Fall through cleanly to full re-parse
        }
      }

      // Full parse path (new session, --full, DSH zstd, or rewritten/truncated file)
      try {
        const parsed = src.parser(src.filePath, src.stat, cfg);
        if (parsed.warnings?.length) warnings.push(...parsed.warnings);

        const s = parsed.session;
        const ownerKey = existingUidToSourceKey.get(s.session_uid);
        const uidOwnedByOtherActive = ownerKey && ownerKey !== src.sourceKey && sources.some((x) => x.sourceKey === ownerKey);
        if (src.hasCollision || claimedUids.has(s.session_uid) || uidOwnedByOtherActive) {
          s.session_uid = `${s.session_uid}:${pathHash8(src.filePath)}`;
        }
        claimedUids.add(s.session_uid);

        if (!parsed.events.length) {
          if (prev) {
            db.exec('BEGIN');
            deleteEventsWithShort(prev.session_uid);
            deleteSession.run(prev.session_uid);
            db.exec('COMMIT');
            deletedSessions += 1;
          } else {
            skippedSessions += 1;
          }
          continue;
        }

        let passInserted = 0;
        db.exec('BEGIN');
        if (prev && prev.session_uid !== s.session_uid) {
          deleteEventsWithShort(prev.session_uid);
          deleteSession.run(prev.session_uid);
        }
        upsertSession.run(
          s.session_uid, s.tool, s.raw_id, s.repo, s.cwd, s.title, s.preview,
          s.started_at, s.updated_at, s.turn_count, s.event_count,
          s.source_path, s.source_key, s.file_mtime_ms, s.file_size,
          s.byte_offset, s.last_seq, s.head_hash, s.tail_hash
        );
        deleteEventsWithShort(s.session_uid);
        for (const ev of parsed.events) {
          const inserted = insertEvent.run(
            s.session_uid, ev.seq, ev.role, ev.event_type,
            ev.created_at, ev.content, ev.tool_names, ev.files_touched
          );
          const evTokens = buildShortTokens(ev.content, ev.files_touched);
          if (evTokens) insertEventShort.run(inserted.lastInsertRowid, evTokens);
          passInserted += 1;
        }
        db.exec('COMMIT');
        insertedEvents += passInserted;
        liveUids.add(s.session_uid);
        updatedSessions += 1;
      } catch {
        try { db.exec('ROLLBACK'); } catch {}
        errors += 1;
      }
    }

    for (const [sKey, row] of existingBySourceKey.entries()) {
      if (failedTools.has(row.tool)) continue;
      if (liveUids.has(row.session_uid)) continue;
      if (!activeSourceKeys.has(sKey)) {
        db.exec('BEGIN');
        try {
          deleteEventsWithShort(row.session_uid);
          deleteSession.run(row.session_uid);
          db.exec('COMMIT');
          deletedSessions += 1;
        } catch {
          try { db.exec('ROLLBACK'); } catch {}
          errors += 1;
        }
      }
    }

    // L1 Notes & Knowledge Bases (metadata-only diff: zero payload/length(content) reads on hot path)
    const existingNotes = new Map();
    for (const row of db.prepare(`SELECT id, note_uid, source, file_mtime_ms, file_size, truncated, max_chars_applied FROM notes`).all()) {
      existingNotes.set(row.note_uid, row);
    }
    const upsertNote = db.prepare(`
      INSERT INTO notes (note_uid, source, title, repo, file_path, updated_at, file_mtime_ms, file_size, truncated, max_chars_applied, content)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(note_uid) DO UPDATE SET
        title=excluded.title, repo=excluded.repo, updated_at=excluded.updated_at,
        file_mtime_ms=excluded.file_mtime_ms, file_size=excluded.file_size,
        truncated=excluded.truncated, max_chars_applied=excluded.max_chars_applied, content=excluded.content
    `);
    const deleteNote = db.prepare(`DELETE FROM notes WHERE note_uid = ?`);
    const getNoteId = db.prepare(`SELECT id FROM notes WHERE note_uid = ?`);
    const deleteNoteShort = db.prepare(`DELETE FROM notes_short_fts WHERE rowid = ?`);
    const insertNoteShort = db.prepare(`INSERT INTO notes_short_fts(rowid, tokens) VALUES (?, ?)`);

    const notesAlignVer = db.prepare(`SELECT value FROM meta WHERE key = 'notes_line_aligned'`).get()?.value || '';
    const notesNeedLineReindex = notesAlignVer !== '1';
    const { notes: noteSources, failedSources, warnings: noteWarnings } = discoverNoteSources(cfg);
    if (noteWarnings.length) warnings.push(...noteWarnings);
    const activeNoteUids = new Set();
    let updatedNotes = 0;
    for (const n of noteSources) {
      const uid = `${n.source}:${normalizePathKey(n.filePath)}`;
      activeNoteUids.add(uid);
      const mtime = Math.floor(n.stat.mtimeMs);
      const prev = existingNotes.get(uid);
      const maxChars = n.maxChars || cfg.noteMaxChars || DEFAULT_NOTE_MAX_CHARS;
      // Re-index any previously truncated note when effective maxChars increased (covers both 20KB & 80KB legacy limits)
      const needsLimitUpgrade = prev && prev.truncated === 1 && maxChars > (prev.max_chars_applied || 0);
      if (!full && !needsLimitUpgrade && !notesNeedLineReindex && prev && prev.file_mtime_ms === mtime && prev.file_size === n.stat.size) continue;
      try {
        const raw = fs.readFileSync(n.filePath, 'utf8');
        // Preserve leading lines so stored content stays line-aligned with the on-disk file (match_line = real file line).
        const cleaned = redactSecrets(raw.replace(/^\uFEFF/, '')).trimEnd();
        if (!cleaned.trim()) continue;
        const bodyNoFm = cleaned.replace(/^(?:[ \t]*\r?\n)*---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
        const noteTitle = (bodyNoFm.match(/^#\s+(.+)$/m)?.[1] || path.basename(n.filePath, path.extname(n.filePath))).slice(0, 160);
        const repo = inferRepo(path.dirname(n.filePath), cleaned.slice(0, 600), cfg);
        const isTruncated = cleaned.length > maxChars ? 1 : 0;
        const clipped = clipText(cleaned, maxChars);
        db.exec('BEGIN');
        try {
          upsertNote.run(
            uid, n.source, noteTitle, repo, n.filePath,
            toIsoTime(n.stat.mtimeMs), mtime, n.stat.size, isTruncated, maxChars, clipped
          );
          const noteId = getNoteId.get(uid)?.id;
          if (noteId !== undefined) {
            deleteNoteShort.run(noteId);
            const noteTokens = buildShortTokens(noteTitle, clipped);
            if (noteTokens) insertNoteShort.run(noteId, noteTokens);
          }
          db.exec('COMMIT');
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch {}
          throw err;
        }
        updatedNotes += 1;
      } catch {
        errors += 1;
      }
    }

    let deletedNotes = 0;
    for (const [uid, row] of existingNotes.entries()) {
      if (failedSources.has(row.source)) continue;
      if (!activeNoteUids.has(uid)) {
        db.exec('BEGIN');
        try {
          deleteNoteShort.run(row.id);
          deleteNote.run(uid);
          db.exec('COMMIT');
          deletedNotes += 1;
        } catch {
          try { db.exec('ROLLBACK'); } catch {}
          errors += 1;
        }
      }
    }

    const nowMs = Date.now();
    db.prepare(`INSERT INTO meta(key, value) VALUES ('notes_line_aligned', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run();
    db.prepare(`INSERT INTO meta(key, value) VALUES ('last_sync_ms', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(nowMs));
    db.prepare(`INSERT INTO meta(key, value) VALUES ('last_sync_iso', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(new Date(nowMs).toISOString());

    return {
      skipped: false,
      dbPath: targetDb,
      discoveredSessions: sources.length,
      updatedSessions,
      tailAppendedSessions,
      skippedSessions,
      deletedSessions,
      insertedEvents,
      updatedNotes,
      deletedNotes,
      errors,
      warnings: warnings.slice(0, 10),
      elapsedMs: nowMs - t0,
    };
  } finally {
    try { db?.close(); } catch {}
    releaseSyncLock(lock);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const full = process.argv.includes('--full');
  console.log(JSON.stringify(syncAll({ full }), null, 2));
}
