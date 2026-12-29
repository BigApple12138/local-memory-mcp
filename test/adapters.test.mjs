// Adapter & ingestion integration tests: 7 agents, tail-append, rewrite fallback,
// Cursor WAL & chronological prefix-scan sorting, zero-KB mode, and schema v5 backfill.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { syncAll } from '../src/ingest.mjs';
import { loadConfig } from '../src/config.mjs';
import { openWriteDb } from '../src/schema.mjs';
import { getStatus } from '../src/mcp-server.mjs';
import { parseCursorWorkspaceDb } from '../src/adapters/cursor.mjs';
import { createIsolatedFixture } from './helpers.mjs';

test('incremental sync handles tail-append, partial lines, >4KB mid-file rewrite, head rewrite, rename, and deletion', () => {
  const fx = createIsolatedFixture();
  try {
    const cfg = loadConfig(fx.cfgPath);
    const s1 = syncAll({ config: cfg, full: true });
    assert.equal(s1.errors, 0);
    assert.equal(s1.updatedSessions, 8);
    assert.equal(s1.updatedNotes, 8); // template skipped

    const qSessPath = path.join(fx.tmpRoot, 'qoder', 'proj-b', 'q-sess-1.jsonl');
    const partialLineHead = '{"type":"assistant","timestamp":"2026-12-21T02:05:00Z","cwd":"/work/payments-api","message":{"role":"assistant","content":[{"type":"text","text":"';
    const partialLineTail = '尾部半行续写成功_PARTIAL_TAIL_OK"}]}}\n';
    fs.appendFileSync(
      qSessPath,
      '\n' + JSON.stringify({ type: 'user', timestamp: '2026-12-21T02:04:00Z', cwd: '/work/payments-api', message: { role: 'user', content: '新增尾部续读验证_TAIL_APPEND_OK' } }) + '\n' + partialLineHead
    );
    const sTail1 = syncAll({ config: cfg, full: false });
    assert.equal(sTail1.errors, 0);
    assert.equal(sTail1.tailAppendedSessions, 1, 'Expected O(delta) byte-offset tail append');
    assert.equal(sTail1.insertedEvents, 1, 'Half-written trailing line must wait without error');

    fs.appendFileSync(qSessPath, partialLineTail);
    const sTail2 = syncAll({ config: cfg, full: false });
    assert.equal(sTail2.tailAppendedSessions, 1);
    assert.equal(sTail2.insertedEvents, 1, 'Completed trailing line must be appended on next sync');

    const bigPrefix = JSON.stringify({ type: 'user', timestamp: '2026-12-21T03:00:00Z', cwd: '/work/payments-api', message: { role: 'user', content: 'HEAD_STAYS_SAME_' + 'X'.repeat(4500) } });
    const bigLine2Orig = JSON.stringify({ type: 'assistant', timestamp: '2026-12-21T03:01:00Z', cwd: '/work/payments-api', message: { role: 'assistant', content: [{ type: 'text', text: 'MID_ORIGINAL_CONTENT_' + 'Y'.repeat(500) }] } });
    const bigPath = fx.writeFile('qoder/proj-b/q-big-tail.jsonl', `${bigPrefix}\n${bigLine2Orig}\n`);
    const sBig1 = syncAll({ config: cfg, full: false });
    assert.equal(sBig1.updatedSessions, 1);

    const bigLine2Rewritten = JSON.stringify({ type: 'assistant', timestamp: '2026-12-21T03:02:00Z', cwd: '/work/payments-api', message: { role: 'assistant', content: [{ type: 'text', text: 'MID_REWRITTEN_DETECTED_OK_' + 'Z'.repeat(800) }] } });
    fs.writeFileSync(bigPath, `${bigPrefix}\n${bigLine2Rewritten}\n`);
    const sBig2 = syncAll({ config: cfg, full: false });
    assert.equal(sBig2.tailAppendedSessions, 0, 'Mid-file (>4KB) rewrite must invalidate tail_hash and fall back to full re-parse');
    assert.equal(sBig2.updatedSessions, 1);

    const codexSessPath = path.join(fx.tmpRoot, 'codex', '2026', '12', '20', 'rollout-cx-1.jsonl');
    fs.writeFileSync(codexSessPath, [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-12-20T09:00:00Z', payload: { cwd: '/work/web-console' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-20T09:00:05Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '重写后保留虚拟滚动性能指标并追加更多说明文字确保文件更长' }] } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-20T09:01:00Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已完成 web-console 虚拟滚动重构与重写回退校验_REWRITE_OK。' }] } }),
    ].join('\n'));
    const sRewrite = syncAll({ config: cfg, full: false });
    assert.equal(sRewrite.tailAppendedSessions, 0, 'Head-hash mismatch must fall back to full re-parse');
    assert.equal(sRewrite.updatedSessions, 1);

    fs.unlinkSync(fx.removableSession);
    fs.unlinkSync(fx.removableNote);
    const movedFrom = path.join(fx.tmpRoot, 'claude', 'proj-a', 'cc-sess-1.jsonl');
    const movedTo = path.join(fx.tmpRoot, 'claude', 'proj-renamed', 'cc-sess-1.jsonl');
    fs.mkdirSync(path.dirname(movedTo), { recursive: true });
    fs.renameSync(movedFrom, movedTo);

    const s2 = syncAll({ config: cfg, full: false });
    assert.equal(s2.deletedSessions, 1, 'Deleted session file must be reclaimed (and moved session preserved)');
    assert.equal(s2.deletedNotes, 1, 'Deleted note file must be reclaimed');
  } finally {
    fx.cleanup();
  }
});

test('Cursor adapter preserves index on DB errors, tracks globalStorage WAL updates, and sorts prefix-scan bubbles chronologically', () => {
  const fx = createIsolatedFixture();
  try {
    const cfg = loadConfig(fx.cfgPath);
    const s1 = syncAll({ config: cfg, full: true });
    assert.equal(s1.errors, 0);

    // Corrupt/locked workspace state.vscdb must NOT delete previously indexed session/events
    const cursorBackup = fs.readFileSync(fx.cursorWsDbPath);
    try {
      fs.writeFileSync(fx.cursorWsDbPath, 'NOT_A_VALID_SQLITE_DB_SIMULATING_LOCK_OR_CORRUPTION');
      const sCursorErr = syncAll({ config: cfg, full: false });
      assert.ok(sCursorErr.errors >= 1, 'Unreadable Cursor DB must record an error');
      const dbCheck = openWriteDb(fx.dbPath);
      try {
        const count = dbCheck.prepare(`SELECT COUNT(*) AS c FROM events WHERE session_uid = 'cursor:ws-cursor-1'`).get().c;
        assert.equal(count, 3, 'Previously indexed Cursor events must not be deleted on read error');
      } finally {
        dbCheck.close();
      }
    } finally {
      fs.writeFileSync(fx.cursorWsDbPath, cursorBackup);
    }

    // globalStorage WAL-only updates must trigger incremental re-sync
    const origGlobalMtime = fs.statSync(fx.cursorGlobalDbPath).mtime;
    const gWal = new DatabaseSync(fx.cursorGlobalDbPath);
    try {
      gWal.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
      const insWal = gWal.prepare('INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (?, ?)');
      insWal.run('composerData:comp-lock-1', JSON.stringify({
        _v: 3,
        composerId: 'comp-lock-1',
        name: '分布式锁续期排查',
        createdAt: 1766290001000,
        lastUpdatedAt: 1766290010000,
        fullConversationHeadersOnly: [
          { bubbleId: 'b-1', type: 1 },
          { bubbleId: 'b-2', type: 2 },
          { bubbleId: 'b-3', type: 2 },
        ],
      }));
      insWal.run('bubbleId:comp-lock-1:b-3', JSON.stringify({
        _v: 3,
        type: 2,
        text: 'WAL增量同步回归验证_CursorWalProbe',
        createdAt: 1766290010000,
      }));
      fs.utimesSync(fx.cursorGlobalDbPath, origGlobalMtime, origGlobalMtime);
      const sCursorWal = syncAll({ config: cfg, full: false });
      assert.equal(sCursorWal.errors, 0, 'Cursor WAL sync should succeed cleanly');
      const dbWal = openWriteDb(fx.dbPath);
      try {
        const hit = dbWal.prepare(`SELECT content FROM events WHERE session_uid = 'cursor:ws-cursor-1' AND content LIKE '%CursorWalProbe%'`).get();
        assert.ok(hit, 'Cursor WAL-only update must be discovered and indexed');
      } finally {
        dbWal.close();
      }
    } finally {
      try { gWal.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;'); } catch {}
      try { gWal.close(); } catch {}
    }

    // Prefix-scan fallback sorts out-of-order UUID bubble keys chronologically
    const sortWsDb = path.join(fx.tmpRoot, 'cursor-sort', 'workspaceStorage', 'ws-sort', 'state.vscdb');
    const sortGlobalDb = path.join(fx.tmpRoot, 'cursor-sort', 'globalStorage', 'state.vscdb');
    fs.mkdirSync(path.dirname(sortWsDb), { recursive: true });
    fs.mkdirSync(path.dirname(sortGlobalDb), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(sortWsDb), 'workspace.json'), JSON.stringify({ folder: 'file:///work/payments-api' }));
    const wsDb = new DatabaseSync(sortWsDb);
    try {
      wsDb.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
      wsDb.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
        'composer.composerData',
        JSON.stringify({ allComposers: [{ composerId: 'comp-uuid', name: 'UUID ordering test', createdAt: 1766300000000 }] })
      );
    } finally {
      wsDb.close();
    }
    const gDb = new DatabaseSync(sortGlobalDb);
    try {
      gDb.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)');
      const ins = gDb.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)');
      // Empty/missing header-only entry must fall through to prefix-scan fallback
      ins.run('composerData:comp-uuid', JSON.stringify({
        composerId: 'comp-uuid',
        fullConversationHeadersOnly: [{ bubbleId: 'missing-bubble', type: 1 }],
      }));
      // Lexicographically earlier key has a LATER timestamp; also covers ISO string fallback & invalid JSON row
      ins.run('bubbleId:comp-uuid:aaa-latest', JSON.stringify({ type: 2, text: 'third-message', createdAt: 'not-a-date', timestamp: '2025-12-21T07:33:23.000Z' }));
      ins.run('bubbleId:comp-uuid:mmm-middle', JSON.stringify({ type: 2, text: 'second-message', createdAt: 1766300002000 }));
      ins.run('bubbleId:comp-uuid:zzz-first', JSON.stringify({ type: 1, text: 'first-message', createdAt: 1766300001000 }));
      ins.run('bubbleId:comp-uuid:bbb-nots', JSON.stringify({ type: 2, text: 'no-timestamp-message' }));
      ins.run('bubbleId:comp-uuid:ccc-corrupt', '{not valid json');
    } finally {
      gDb.close();
    }
    const parsed = parseCursorWorkspaceDb(sortWsDb, fs.statSync(sortWsDb), cfg);
    assert.deepEqual(
      parsed.events.map((e) => e.content),
      ['first-message', 'second-message', 'third-message', 'no-timestamp-message'],
      'Prefix-scan fallback must order bubbles chronologically with missing timestamps last'
    );
  } finally {
    fx.cleanup();
  }
});

test('zero-KB and missing-KB configs sync cleanly without errors', () => {
  const fx = createIsolatedFixture();
  try {
    const noKbCfgPath = fx.writeFile('no-kb-config.json', JSON.stringify({
      dbPath: path.join(fx.tmpRoot, 'data', 'no-kb.db'),
      syncTtlMs: 60000,
      enabledTools: ['claude-code'],
      toolPaths: {
        'claude-code': { sessionsDir: path.join(fx.tmpRoot, 'claude'), noteDirs: [], noteFiles: [] },
      },
      knowledgeBases: [],
      extraNoteDirs: [],
      extraNoteFiles: [],
    }, null, 2));
    const noKbCfg = loadConfig(noKbCfgPath);
    const noKbSync = syncAll({ config: noKbCfg, full: true });
    assert.equal(noKbSync.errors, 0);
    assert.equal(noKbSync.updatedSessions, 1);
    assert.equal(noKbSync.updatedNotes, 0);
    const noKbStatus = getStatus(noKbCfg, { forceSync: false });
    assert.equal(noKbStatus.sessions_by_tool.reduce((acc, r) => acc + r.sessions, 0), 1);
    assert.equal(noKbStatus.notes_by_source.length, 0);

    const missingKbCfgPath = fx.writeFile('missing-kb-config.json', JSON.stringify({
      dbPath: path.join(fx.tmpRoot, 'data', 'missing-kb.db'),
      syncTtlMs: 60000,
      enabledTools: ['claude-code'],
      toolPaths: {
        'claude-code': { sessionsDir: path.join(fx.tmpRoot, 'claude'), noteDirs: [], noteFiles: [] },
      },
      knowledgeBases: [
        { path: path.join(fx.tmpRoot, 'missing-obsidian-vault'), defaultSource: 'kb-note' },
      ],
      extraNoteDirs: [],
      extraNoteFiles: [],
    }, null, 2));
    const missingKbCfg = loadConfig(missingKbCfgPath);
    const missingKbSync = syncAll({ config: missingKbCfg, full: true });
    assert.equal(missingKbSync.errors, 0);
    assert.equal(missingKbSync.updatedSessions, 1);
    assert.equal(missingKbSync.updatedNotes, 0);
    const missingKbStatus = getStatus(missingKbCfg, { forceSync: false });
    assert.equal(missingKbStatus.sessions_by_tool.reduce((acc, r) => acc + r.sessions, 0), 1);
    assert.equal(missingKbStatus.notes_by_source.length, 0);
  } finally {
    fx.cleanup();
  }
});

test('schema v5 short-index backfill is atomic and idempotent', () => {
  const fx = createIsolatedFixture();
  const migPath = path.join(fx.tmpRoot, 'data', 'migrate-v5.db');
  let migDb;
  try {
    migDb = openWriteDb(migPath);
    migDb.prepare(`INSERT INTO sessions (session_uid, tool, raw_id, source_path) VALUES ('mig:s1', 'qoder', 'mig', 'x')`).run();
    const migEventId = Number(migDb.prepare(`INSERT INTO events (session_uid, seq, role, content) VALUES ('mig:s1', 1, 'user', '迁移回填验证_ABC')`).run().lastInsertRowid);
    const migNoteId = Number(migDb.prepare(`INSERT INTO notes (note_uid, source, title, file_path, content) VALUES ('kb-note:mig', 'kb-note', '标题回填', 'mig.md', '正文回填测试')`).run().lastInsertRowid);
    migDb.exec(`DELETE FROM meta WHERE key = 'short_index_version'`);
    migDb.close();

    migDb = openWriteDb(migPath);
    const evHits = migDb.prepare(`SELECT rowid FROM events_short_fts WHERE events_short_fts MATCH ?`).all('"验证"').map((r) => r.rowid);
    assert.deepEqual(evHits, [migEventId], 'Backfill must index pre-existing events');
    const noteHits = migDb.prepare(`SELECT rowid FROM notes_short_fts WHERE notes_short_fts MATCH ?`).all('"回填"').map((r) => r.rowid);
    assert.deepEqual(noteHits, [migNoteId], 'Backfill must index pre-existing notes');
    assert.equal(migDb.prepare(`SELECT value FROM meta WHERE key = 'short_index_version'`).get()?.value, '1');
    migDb.close();

    migDb = openWriteDb(migPath);
    const again = migDb.prepare(`SELECT rowid FROM events_short_fts WHERE events_short_fts MATCH ?`).all('"验证"').map((r) => r.rowid);
    assert.deepEqual(again, [migEventId], 'Reopening must be idempotent (no duplicate postings)');
  } finally {
    try { migDb?.close(); } catch {}
    fx.cleanup();
  }
});
