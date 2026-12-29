// End-to-end MCP stdio protocol, search, pagination, citations, SQL/file sandboxing,
// CLI doctor subprocess, and optional strict repo isolation tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { syncAll } from '../src/ingest.mjs';
import { loadConfig } from '../src/config.mjs';
import { openWriteDb } from '../src/schema.mjs';
import { CLI_PATH, REPO_ROOT, createIsolatedFixture, withMcpClient } from './helpers.mjs';

test('MCP stdio protocol, 7 tools, search/pagination/citations, sandboxes, and CLI doctor', async () => {
  const fx = createIsolatedFixture();
  try {
    const cfg = loadConfig(fx.cfgPath);
    assert.equal(syncAll({ config: cfg, full: true }).errors, 0);

    // Prepare tail-append, partial-line, >4KB mid-rewrite, head rewrite, rename, and deletion states
    const qSessPath = path.join(fx.tmpRoot, 'qoder', 'proj-b', 'q-sess-1.jsonl');
    const partialLineHead = '{"type":"assistant","timestamp":"2026-12-21T02:05:00Z","cwd":"/work/payments-api","message":{"role":"assistant","content":[{"type":"text","text":"';
    const partialLineTail = '尾部半行续写成功_PARTIAL_TAIL_OK"}]}}\n';
    fs.appendFileSync(
      qSessPath,
      '\n' + JSON.stringify({ type: 'user', timestamp: '2026-12-21T02:04:00Z', cwd: '/work/payments-api', message: { role: 'user', content: '新增尾部续读验证_TAIL_APPEND_OK' } }) + '\n' + partialLineHead
    );
    syncAll({ config: cfg, full: false });
    fs.appendFileSync(qSessPath, partialLineTail);
    syncAll({ config: cfg, full: false });

    const bigPrefix = JSON.stringify({ type: 'user', timestamp: '2026-12-21T03:00:00Z', cwd: '/work/payments-api', message: { role: 'user', content: 'HEAD_STAYS_SAME_' + 'X'.repeat(4500) } });
    const bigLine2Orig = JSON.stringify({ type: 'assistant', timestamp: '2026-12-21T03:01:00Z', cwd: '/work/payments-api', message: { role: 'assistant', content: [{ type: 'text', text: 'MID_ORIGINAL_CONTENT_' + 'Y'.repeat(500) }] } });
    const bigPath = fx.writeFile('qoder/proj-b/q-big-tail.jsonl', `${bigPrefix}\n${bigLine2Orig}\n`);
    syncAll({ config: cfg, full: false });
    const bigLine2Rewritten = JSON.stringify({ type: 'assistant', timestamp: '2026-12-21T03:02:00Z', cwd: '/work/payments-api', message: { role: 'assistant', content: [{ type: 'text', text: 'MID_REWRITTEN_DETECTED_OK_' + 'Z'.repeat(800) }] } });
    fs.writeFileSync(bigPath, `${bigPrefix}\n${bigLine2Rewritten}\n`);
    syncAll({ config: cfg, full: false });

    const codexSessPath = path.join(fx.tmpRoot, 'codex', '2026', '12', '20', 'rollout-cx-1.jsonl');
    fs.writeFileSync(codexSessPath, [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-12-20T09:00:00Z', payload: { cwd: '/work/web-console' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-20T09:00:05Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '重写后保留虚拟滚动性能指标并追加更多说明文字确保文件更长' }] } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-20T09:01:00Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已完成 web-console 虚拟滚动重构与重写回退校验_REWRITE_OK。' }] } }),
    ].join('\n'));
    syncAll({ config: cfg, full: false });

    fs.unlinkSync(fx.removableSession);
    fs.unlinkSync(fx.removableNote);
    syncAll({ config: cfg, full: false });

    // Inject out-of-root rogue note records directly into DB to verify note_read realpath sandbox
    const rogueDb = openWriteDb(fx.dbPath);
    try {
      const ins = rogueDb.prepare(`
        INSERT INTO notes (note_uid, source, title, repo, file_path, updated_at, file_mtime_ms, file_size, content)
        VALUES (?, 'kb-index', 'rogue', '', ?, '2026-12-21T00:00:00Z', 1, 10, 'rogue')
      `);
      ins.run('rogue:cfg', fx.cfgPath);
      ins.run('rogue:sibling', fx.siblingEvil);
    } finally {
      rogueDb.close();
    }

    await withMcpClient(fx.cfgPath, {}, async ({ rpc, sendRawNull, notify, parseTool, getStderr }) => {
      assert.equal((await sendRawNull('{broken')).error.code, -32700);
      assert.equal((await sendRawNull('[{"jsonrpc":"2.0","id":1,"method":"ping"}]')).error.code, -32600);

      const initBad = await rpc('initialize', { protocolVersion: '9999-99-99', capabilities: {} });
      assert.equal(initBad.result.protocolVersion, '2025-06-18', 'Unknown protocolVersion should fall back to latest supported');
      const initOk = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
      assert.equal(initOk.result.protocolVersion, '2025-03-26');
      const pkgVersion = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
      assert.equal(initOk.result.serverInfo.version, pkgVersion, 'MCP serverInfo.version must match package.json');
      notify('notifications/initialized');

      assert.equal((await rpc('tools/call', { name: 'no_such_tool', arguments: {} })).error.code, -32602);
      assert.equal((await rpc('no/such/method', {})).error.code, -32601);

      const toolList = (await rpc('tools/list', {})).result.tools;
      assert.equal(toolList.length, 7);
      for (const t of toolList) {
        for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
          assert.equal(typeof t.annotations?.[hint], 'boolean', `${t.name} must declare boolean annotations.${hint}`);
        }
        assert.equal(t.annotations.readOnlyHint, false, `${t.name} auto-syncs the local index, so it is not read-only`);
        assert.equal(t.annotations.destructiveHint, false, `${t.name} must not be destructive`);
        assert.equal(t.annotations.idempotentHint, true, `${t.name} must be idempotent`);
        assert.equal(t.annotations.openWorldHint, false, `${t.name} must not reach the network`);
      }

      const status = parseTool(await rpc('tools/call', { name: 'memory_status', arguments: {} }));
      assert.equal(status.isError, false);
      assert.equal(status.data.strict_repo, false, 'strict_repo must default to false for backward compatibility');
      assert.deepEqual(
        status.data.sessions_by_tool.map((r) => r.tool).sort(),
        ['antigravity', 'claude-code', 'codex', 'cursor', 'dsh', 'qoder', 'workbuddy']
      );

      // Cursor adapter end-to-end search, repo inference, read, and redaction
      const cursorHit = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'Redisson', tool: 'cursor' } }));
      assert.equal(cursorHit.data.count, 1);
      assert.equal(cursorHit.data.hits[0].tool, 'cursor');
      assert.equal(cursorHit.data.hits[0].repo, 'payments-api');
      const cursorRead = parseTool(await rpc('tools/call', { name: 'sessions_read', arguments: { session_uid: 'cursor:ws-cursor-1' } }));
      assert.equal(cursorRead.isError, false);
      assert.equal(cursorRead.data.events.length, 3);
      assert.ok(cursorRead.data.events.every((e) => !e.content.includes('CursorSecret999') && !e.content.includes('BubbleSecret888')));

      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'UNIQUE_DEL' } })).data.count, 0);

      const dshHit = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '分布式事务' } }));
      assert.equal(dshHit.data.mode, 'fts5-trigram');
      assert.equal(dshHit.data.count, 1);
      assert.equal(dshHit.data.hits[0].tool, 'dsh');

      const shortHit = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '风控' } }));
      assert.equal(shortHit.data.mode, 'fts5-bigram');
      assert.equal(shortHit.data.count, 2);
      assert.equal(shortHit.data.scanned_events, undefined);
      assert.ok(shortHit.data.hits.every((h) => h.tool === 'qoder'));

      const oneCharHit = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '风' } }));
      assert.equal(oneCharHit.data.mode, 'fts5-bigram');
      assert.equal(oneCharHit.data.count, 2);

      const mixedShort = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '中A' } }));
      assert.equal(mixedShort.data.mode, 'fts5-bigram');
      assert.equal(mixedShort.data.count, 1);
      const mixedFts = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '灰度发布 中A' } }));
      assert.equal(mixedFts.data.mode, 'fts5-trigram+bigram');
      assert.equal(mixedFts.data.count, 1);
      assert.equal(parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: '中A', source: 'kb-distilled' } })).data.count, 1);

      const unicodeShort = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'Ж' } }));
      assert.equal(unicodeShort.data.mode, 'fts5-bigram');
      assert.equal(unicodeShort.data.count, 1);
      const unicodeFts = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '灰度发布 Ж' } }));
      assert.equal(unicodeFts.data.mode, 'fts5-trigram+bigram');
      assert.equal(unicodeFts.data.count, 1);
      assert.equal(parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: 'Ж', source: 'kb-distilled' } })).data.count, 1);
      assert.equal(parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: '唯一索引 Ж', source: 'kb-distilled' } })).data.count, 1);

      const symbolShort = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '（中' } }));
      assert.equal(symbolShort.data.mode, 'short-term-scan');
      assert.equal(symbolShort.data.count, 1);

      const tailShort = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '续读' } }));
      assert.equal(tailShort.data.mode, 'fts5-bigram');
      assert.equal(tailShort.data.count, 1);
      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '除标' } })).data.count, 0);
      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'ZZ' } })).data.count, 1);
      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'YY' } })).data.count, 0);

      const eqp = parseTool(await rpc('tools/call', {
        name: 'sessions_query',
        arguments: {
          sql: 'EXPLAIN QUERY PLAN SELECT e.session_uid, s.tool FROM events e JOIN sessions s ON s.session_uid = e.session_uid ORDER BY e.created_at DESC LIMIT 30001',
        },
      }));
      assert.equal(eqp.isError, false);
      const planDetails = eqp.data.rows.map((r) => String(r.detail || '')).join(' | ');
      assert.match(planDetails, /idx_events_created/i);
      assert.ok(!/TEMP B-TREE/i.test(planDetails));

      assert.ok(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'payments-api' } })).data.count >= 2);
      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'TAIL_APPEND_OK' } })).data.count, 1);
      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'PARTIAL_TAIL_OK' } })).data.count, 1);
      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'REWRITE_OK' } })).data.count, 1);
      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'MID_REWRITTEN_DETECTED_OK' } })).data.count, 1);
      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'MID_ORIGINAL_CONTENT' } })).data.count, 0);

      const midNote = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: 'MIDDLE_MARKER_998', source: 'kb-distilled' } }));
      assert.equal(midNote.data.count, 1);
      assert.equal(midNote.data.notes[0].content_truncated, false);

      const nanList = parseTool(await rpc('tools/call', { name: 'sessions_list', arguments: { limit: 'abc', until: '2026-12-22' } }));
      assert.equal(nanList.isError, false);
      assert.ok(nanList.data.count > 0 && nanList.data.count <= 20);
      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_list', arguments: { tool: 'unknown-tool' } })).isError, true);

      // sessions_list cursor pagination
      const allList = parseTool(await rpc('tools/call', { name: 'sessions_list', arguments: { limit: 100 } }));
      assert.equal(allList.data.next_cursor, null);
      const seenUids = new Set();
      let listCursor = null;
      let listPages = 0;
      for (;;) {
        const page = parseTool(await rpc('tools/call', { name: 'sessions_list', arguments: { limit: 2, ...(listCursor ? { cursor: listCursor } : {}) } }));
        assert.equal(page.isError, false);
        for (const s of page.data.sessions) {
          assert.ok(!seenUids.has(s.session_uid), `Duplicate session across pages: ${s.session_uid}`);
          seenUids.add(s.session_uid);
        }
        listPages += 1;
        listCursor = page.data.next_cursor;
        if (!listCursor) break;
        assert.ok(listPages < 20);
      }
      assert.equal(seenUids.size, allList.data.count);
      assert.ok(listPages >= 2);
      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_list', arguments: { cursor: 'not-a-cursor' } })).isError, true);

      // notes_search line-aligned citations
      const notePos = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: '唯一索引', source: 'kb-distilled' } }));
      assert.equal(notePos.data.count, 1);
      assert.ok(notePos.data.notes[0].note_uid.startsWith('kb-distilled:'));
      assert.equal(notePos.data.notes[0].match_line, 3);
      const alignPos = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: '秘密块之后的定位标记', source: 'kb-distilled' } }));
      assert.equal(alignPos.data.count, 1);
      assert.equal(alignPos.data.notes[0].match_line, 10);
      const headPos = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: '大型踩坑', source: 'kb-distilled' } }));
      assert.equal(headPos.data.notes[0].match_line, 1);
      const midPos = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: 'MIDDLE_MARKER_998', source: 'kb-distilled' } }));
      assert.equal(midPos.data.notes[0].match_line, 1204);
      const truncHead = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: 'HEAD_MARKER_555', source: 'kb-small' } }));
      assert.equal(truncHead.data.notes[0].content_truncated, true);
      assert.equal(truncHead.data.notes[0].match_line, 2);
      const truncTail = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: 'TAIL_MARKER_777', source: 'kb-small' } }));
      assert.equal(truncTail.data.notes[0].match_line, null);
      const listedNotes = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { source: 'kb-distilled', limit: 3 } }));
      assert.ok(listedNotes.data.notes.every((n) => typeof n.note_uid === 'string' && n.match_line === null));

      const rd = parseTool(await rpc('tools/call', { name: 'sessions_read', arguments: { session_uid: 'codex:rollout-cx-1', from_seq: 'bad', to_seq: 999999, max_chars: 'bad' } }));
      assert.equal(rd.isError, false);
      assert.ok(rd.data.window.to_seq <= 200);
      assert.ok(rd.data.events.some((e) => e.content.includes('虚拟滚动')));

      const wikiHit = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: '避坑', source: 'kb-repo-wiki', repo: 'payments-api' } }));
      assert.equal(wikiHit.data.count, 1);

      const noteRead = parseTool(await rpc('tools/call', { name: 'note_read', arguments: { file_path: fx.kbDistilled, start_line: 'bad', end_line: 20 } }));
      assert.equal(noteRead.isError, false);
      assert.ok(!noteRead.data.content.includes('NeverLeakMe123'));
      assert.equal(parseTool(await rpc('tools/call', { name: 'note_read', arguments: { file_path: fx.kbDotHidden } })).isError, false);
      const rogueRead = parseTool(await rpc('tools/call', { name: 'note_read', arguments: { file_path: fx.cfgPath } }));
      assert.equal(rogueRead.isError, true);
      assert.match(rogueRead.raw, /Access denied/i);
      const siblingRead = parseTool(await rpc('tools/call', { name: 'note_read', arguments: { file_path: fx.siblingEvil } }));
      assert.equal(siblingRead.isError, true);
      assert.match(siblingRead.raw, /Access denied/i);

      // sessions_query positive & negative bypasses
      const qPos = parseTool(await rpc('tools/call', {
        name: 'sessions_query',
        arguments: { sql: "SELECT replace(tool, '-', '_') AS t FROM sessions WHERE title LIKE '%update%' OR 1=1", max_rows: 2 },
      }));
      assert.equal(qPos.isError, false, qPos.raw);
      assert.equal(qPos.data.returned_rows, 2);
      assert.equal(qPos.data.has_more, true);
      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_query', arguments: { sql: 'PRAGMA table_info(sessions)' } })).isError, false);

      const forbidden = [
        'DROP TABLE sessions',
        'SELECT 1; DROP TABLE sessions',
        '/* c */ DELETE FROM events',
        'WITH x AS (SELECT 1) DELETE FROM events',
        'PRAGMA query_only = 0',
        'PRAGMA query_only(0)',
        'PRAGMA journal_mode(wal)',
        "SELECT load_extension('evil.dll')",
        "ATTACH DATABASE 'x.db' AS x",
        "REPLACE INTO meta VALUES ('a','b')",
        'SELECT randomblob(100000000)',
        'SELECT zeroblob(100000000)',
      ];
      for (const badSql of forbidden) {
        assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_query', arguments: { sql: badSql } })).isError, true, `Must reject: ${badSql}`);
      }

      assert.equal(getStderr().trim(), '', `Expected clean stderr, got: ${getStderr()}`);
    });

    // CLI doctor subprocess check
    const docRun = await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['--no-warnings', CLI_PATH, 'doctor'], { env: { ...process.env, LOCAL_MEMORY_CONFIG: fx.cfgPath } });
      let out = '';
      p.stdout.on('data', (d) => { out += d.toString(); });
      p.on('error', reject);
      p.on('close', (code) => resolve({ code, out }));
    });
    assert.equal(docRun.code, 0, `doctor should exit 0, stdout: ${docRun.out.slice(0, 400)}`);
    const doc = JSON.parse(docRun.out);
    assert.equal(doc.ok, true);
    const docIds = new Set(doc.checks.map((c) => c.id));
    for (const id of ['node', 'config', 'db-path', 'schema', 'short-index', 'tools', 'notes', 'db']) {
      assert.ok(docIds.has(id), `doctor report missing check "${id}"`);
    }
    assert.equal(doc.checks.find((c) => c.id === 'short-index').status, 'ok');
    assert.equal(doc.checks.find((c) => c.id === 'tools').status, 'ok');
    assert.ok(doc.checks.find((c) => c.id === 'db').detail.events > 0);
  } finally {
    fx.cleanup();
  }
});

test('strict repo isolation mode enforces defaultRepo pinning, include_global, cross_repo, and query lock', async () => {
  const fx = createIsolatedFixture();
  try {
    const cfg = loadConfig(fx.cfgPath);
    assert.equal(syncAll({ config: cfg, full: true }).errors, 0);

    // Without defaultRepo: missing repo is rejected across tools
    await withMcpClient(fx.cfgPath, { LOCAL_MEMORY_STRICT_REPO: '1', LOCAL_MEMORY_DEFAULT_REPO: '' }, async ({ rpc, notify, parseTool }) => {
      await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
      notify('notifications/initialized');
      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_list', arguments: {} })).isError, true);
      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '虚拟滚动' } })).isError, true);
      assert.equal(parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: '避坑' } })).isError, true);
      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_read', arguments: { session_uid: 'codex:rollout-cx-1' } })).isError, true);
      assert.equal(parseTool(await rpc('tools/call', { name: 'note_read', arguments: { file_path: fx.kbPayWiki } })).isError, true);
    });

    // With defaultRepo alias: pinned to payments-api
    await withMcpClient(fx.cfgPath, { LOCAL_MEMORY_STRICT_REPO: '1', LOCAL_MEMORY_DEFAULT_REPO: 'pay-wiki' }, async ({ rpc, notify, parseTool }) => {
      await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
      notify('notifications/initialized');

      const st = parseTool(await rpc('tools/call', { name: 'memory_status', arguments: {} }));
      assert.equal(st.data.strict_repo, true);
      assert.equal(st.data.default_repo, 'payments-api');

      const sl = parseTool(await rpc('tools/call', { name: 'sessions_list', arguments: { limit: 50 } }));
      assert.equal(sl.isError, false);
      assert.ok(sl.data.count > 0 && sl.data.sessions.every((s) => s.repo === 'payments-api'));

      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '虚拟滚动' } })).data.count, 0);
      const ssCross = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '虚拟滚动', cross_repo: true } }));
      assert.ok(ssCross.data.count >= 2 && ssCross.data.hits.every((h) => h.repo === 'web-console'));

      const ssPinnedRepo = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '虚拟滚动', repo: 'web-console' } }));
      assert.equal(ssPinnedRepo.isError, true);
      assert.match(ssPinnedRepo.raw, /pinned to "payments-api"/i);
      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_list', arguments: { repo: 'web-console' } })).isError, true);
      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '灰度发布', repo: 'pay-wiki' } })).isError, false);

      const nsDef = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: '超时重试' } }));
      assert.equal(nsDef.data.count, 1);
      assert.equal(nsDef.data.notes[0].repo, 'payments-api');
      assert.equal(parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: '唯一索引' } })).data.count, 1);
      assert.equal(parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: '唯一索引', include_global: false } })).data.count, 0);
      assert.equal(parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: '超时重试', cross_repo: true } })).data.count, 2);

      const srDenied = parseTool(await rpc('tools/call', { name: 'sessions_read', arguments: { session_uid: 'codex:rollout-cx-1' } }));
      assert.equal(srDenied.isError, true);
      assert.match(srDenied.raw, /Access denied in strict repo mode/i);
      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_read', arguments: { session_uid: 'codex:rollout-cx-1', cross_repo: true } })).isError, false);

      assert.equal(parseTool(await rpc('tools/call', { name: 'note_read', arguments: { file_path: fx.kbDistilled } })).isError, false);
      const nrNoGlobal = parseTool(await rpc('tools/call', { name: 'note_read', arguments: { file_path: fx.kbDistilled, include_global: false } }));
      assert.equal(nrNoGlobal.isError, true);
      assert.match(nrNoGlobal.raw, /include_global=false/i);
      assert.equal(parseTool(await rpc('tools/call', { name: 'note_read', arguments: { file_path: fx.kbPayWiki } })).isError, false);
      const nrDenied = parseTool(await rpc('tools/call', { name: 'note_read', arguments: { file_path: fx.kbWebWiki } }));
      assert.equal(nrDenied.isError, true);
      assert.match(nrDenied.raw, /Access denied in strict repo mode/i);
      assert.equal(parseTool(await rpc('tools/call', { name: 'note_read', arguments: { file_path: fx.kbWebWiki, cross_repo: true } })).isError, false);

      const sqDenied = parseTool(await rpc('tools/call', { name: 'sessions_query', arguments: { sql: 'SELECT COUNT(*) AS c FROM sessions' } }));
      assert.equal(sqDenied.isError, true);
      assert.match(sqDenied.raw, /disabled in strict repo mode/i);
    });

    // Opt-in allowQueryInStrictRepo
    await withMcpClient(fx.cfgPath, {
      LOCAL_MEMORY_STRICT_REPO: '1',
      LOCAL_MEMORY_DEFAULT_REPO: 'payments-api',
      LOCAL_MEMORY_ALLOW_QUERY_IN_STRICT_REPO: '1',
    }, async ({ rpc, notify, parseTool }) => {
      await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
      notify('notifications/initialized');
      assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_query', arguments: { sql: 'SELECT COUNT(*) AS c FROM sessions' } })).isError, false);
    });
  } finally {
    fx.cleanup();
  }
});
