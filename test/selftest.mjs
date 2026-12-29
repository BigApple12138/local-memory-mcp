// 100% isolated, deterministic test suite for local-memory-mcp.
// Generates synthetic fixtures for all 7 supported agents + a mock Obsidian KB in os.tmpdir().
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import readline from 'node:readline';

import { redactSecrets, cleanInjectedNoise, toIsoTime, inferRepo, safeSliceStart, extractFileMentions } from '../src/redact.mjs';
import { decodeMultiFrameZstd, syncAll } from '../src/ingest.mjs';
import { loadConfig, expandHome } from '../src/config.mjs';
import { openWriteDb } from '../src/schema.mjs';
import { getStatus } from '../src/mcp-server.mjs';
import { buildShortTokens, shortTermToken } from '../src/short-index.mjs';
import { runDoctor } from '../src/doctor.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(__dirname, '..', 'bin', 'cli.mjs');

// ================= 1. UNIT TESTS =================
console.log('--- 1. Unit tests ---');

assert.match(redactSecrets('密码：SuperSecret123'), /\[REDACTED\]/);
assert.match(redactSecrets('密钥＝MyKey987654321'), /\[REDACTED\]/);
assert.match(redactSecrets('postgres://admin:P@ssw0rd99@127.0.0.1:5432/db'), /postgres:\/\/admin:\[REDACTED\]@127\.0\.0\.1/);
assert.match(redactSecrets('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'), /\[REDACTED_JWT\]/);
assert.match(redactSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----'), /\[REDACTED_PRIVATE_KEY\]/);
// Worst-case O(n) checks: 2000x unclosed BEGIN PRIVATE KEY (both without END and with 1 trailing END) must finish in <200ms
const tRe = Date.now();
redactSecrets(('-----BEGIN PRIVATE KEY-----' + 'A'.repeat(200)).repeat(2000));
redactSecrets(('-----BEGIN PRIVATE KEY-----' + 'A'.repeat(200)).repeat(2000) + '-----END PRIVATE KEY-----');
assert.ok(Date.now() - tRe < 200, 'Private key scanner must remain strictly single-pass O(n)');

assert.equal(cleanInjectedNoise('<USER_REQUEST>hello</USER_REQUEST>'), 'hello');
assert.equal(cleanInjectedNoise('before <USER_REQUEST>mid</USER_REQUEST> after'), 'before mid after');
assert.equal(safeSliceStart('a🚀b', 2), 'a');

// URL schemes must not falsely match as Windows drive paths
assert.deepEqual(extractFileMentions('see https://github.com/org/repo/pull/1'), []);
assert.ok(extractFileMentions('edited src/mcp-server.mjs').includes('src/mcp-server.mjs'));

assert.equal(toIsoTime(1700000000), '2023-11-14T22:13:20.000Z');
assert.equal(toIsoTime(1700000000000), '2023-11-14T22:13:20.000Z');
assert.equal(toIsoTime(1700000000000000), '2023-11-14T22:13:20.000Z');
assert.equal(toIsoTime(1700000000000000000), '2023-11-14T22:13:20.000Z');
assert.equal(toIsoTime('not-a-date'), '');

const repoOpts = { knownRepos: ['payments-api', 'web-console'], repoAliases: { 'pay-wiki': 'payments-api' } };
assert.equal(inferRepo('/vault/05_Projects/pay-wiki', '', repoOpts), 'payments-api');
assert.notEqual(inferRepo('/vault/02_Distilled/concepts/retry-policy.md', '', repoOpts), 'retry-policy.md');

const f1 = zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"dsh-s1","cwd":"/work/payments-api","createdAt":1760000000000}\n'));
const f2 = zlib.zstdCompressSync(Buffer.from('{"type":"user/message","time":1760000001000,"data":{"content":[{"type":"text","text":"排查分布式事务幂等键冲突"}]}}\n'));
const f3 = zlib.zstdCompressSync(Buffer.from('{"type":"assistant/message","time":1760000002000,"data":{"message":{"content":[{"type":"text","text":"已定位到 payments-api 的幂等键冲突"}]}}}\n'));
const multiZstd = Buffer.concat([f1, f2, f3]);
const dec = decodeMultiFrameZstd(multiZstd);
assert.equal(dec.okFrames, 3);
assert.equal(dec.failedFrames, 0);
assert.throws(() => decodeMultiFrameZstd(Buffer.from('plain text')));
assert.throws(() => decodeMultiFrameZstd(multiZstd, 20), /safety limit/i, 'zstd bomb limit must reject oversized output');

// Relative path in config resolves against config dir (not volatile process.cwd())
assert.equal(expandHome('./data/mem.db', path.resolve('/opt/lm')), path.resolve('/opt/lm/data/mem.db'));

// Starter config.example.json ships with zero external KB / Obsidian dependencies
const starterCfg = loadConfig(path.resolve(__dirname, '..', 'config.example.json'));
assert.deepEqual(starterCfg.knowledgeBases, [], 'config.example.json should default knowledgeBases to []');

// Package & MCP Registry metadata stay synchronized
const pkgMeta = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
const srvMeta = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'server.json'), 'utf8'));
assert.equal(pkgMeta.version, srvMeta.version, 'package.json and server.json versions must match');
assert.equal(pkgMeta.version, srvMeta.packages[0].version, 'server.json packages[0].version must match package.json');
assert.match(pkgMeta.description, /cursor/i, 'package.json description should mention Cursor');
assert.ok(pkgMeta.keywords.includes('cursor'), 'package.json keywords should include cursor');
assert.ok(pkgMeta.scripts.doctor, 'package.json scripts should include doctor');
assert.match(srvMeta.description, /7 agents/i, 'server.json description should reflect 7 agents');
const srvEnvNames = new Set((srvMeta.packages[0].environmentVariables || []).map((e) => e.name));
assert.ok(srvEnvNames.has('LOCAL_MEMORY_STRICT_REPO'), 'server.json should declare LOCAL_MEMORY_STRICT_REPO');
assert.ok(srvEnvNames.has('LOCAL_MEMORY_DEFAULT_REPO'), 'server.json should declare LOCAL_MEMORY_DEFAULT_REPO');

// Multi-line secret redaction must preserve line count so note line numbers stay aligned with the file
const pemSample = 'line1\n-----BEGIN RSA PRIVATE KEY-----\nAAAAB3NzaC1yc2EAAAADAQAB\nBBBBDQYJKoZIhvcNAQEL\n-----END RSA PRIVATE KEY-----\nline6';
const pemRedacted = redactSecrets(pemSample);
assert.ok(pemRedacted.includes('[REDACTED_PRIVATE_KEY]'));
assert.equal(pemRedacted.split('\n').length, pemSample.split('\n').length, 'Multi-line secret redaction must preserve line count');
assert.ok(pemRedacted.split('\n')[5] === 'line6', 'Content after a redacted PEM block must stay on the same line number');

// Short-term bigram index helpers: unigram + adjacent bigram tokens over letters/digits only
const sTok = buildShortTokens('中A混排 ж!', 'Foo-Bar');
const sTokList = sTok.split(' ');
for (const tok of ['中', '中a', '混', 'ж', 'fo', 'oo', 'ba', 'ar']) {
  assert.ok(sTokList.includes(tok), `buildShortTokens should include "${tok}", got: ${sTok}`);
}
for (const tok of ['ab', 'o-b']) {
  assert.ok(!sTokList.includes(tok), `punctuation/whitespace must not create cross-boundary tokens: ${tok}`);
}
assert.ok(sTokList.every((t) => /^[\p{L}\p{N}]{1,2}$/u.test(t)), 'Every short-index token must be 1-2 word characters');
assert.equal(shortTermToken('中A'), '中a', 'short terms are lowercased for case-insensitive matching');
assert.equal(shortTermToken('Ж'), 'ж');
assert.equal(shortTermToken('风'), '风');
assert.equal(shortTermToken('中!'), null, 'symbol-containing short terms must fall back to the scan path');
assert.equal(shortTermToken('abc'), null, '>=3 char terms belong to trigram FTS');
assert.equal(buildShortTokens('!!!'), '', 'text with no word characters yields no tokens');

console.log('Unit tests OK!');

// ================= 2. SYNTHETIC 7-AGENT + OBSIDIAN FIXTURES =================
console.log('--- 2. Creating isolated 7-agent + KB fixtures ---');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'local-memory-test-'));
const writeFile = (rel, content) => {
  const p = path.join(tmpRoot, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
};

try {
  // 1) Claude Code
  writeFile('claude/proj-a/cc-sess-1.jsonl', [
    JSON.stringify({ type: 'user', timestamp: '2026-12-20T08:00:00Z', cwd: '/work/payments-api', message: { role: 'user', content: 'Implement circuit breaker in payments-api' } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-12-20T08:01:00Z', cwd: '/work/payments-api', message: { role: 'assistant', content: [{ type: 'text', text: 'Added circuit breaker middleware with fallback.' }] } }),
  ].join('\n'));

  // 2) Codex CLI
  writeFile('codex/2026/12/20/rollout-cx-1.jsonl', [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-12-20T09:00:00Z', payload: { cwd: '/work/web-console' } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-12-20T09:00:05Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '优化前端表格虚拟滚动性能' }] } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-12-20T09:01:00Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已完成 web-console 虚拟滚动重构。' }] } }),
  ].join('\n'));

  // 3) Antigravity
  writeFile('antigravity/ag-conv-1/.system_generated/logs/transcript.jsonl', [
    JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-21T01:00:00Z', content: '<USER_REQUEST>帮我设计异步通知网关限流方案</USER_REQUEST>' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-21T01:01:00Z', content: '建议在 payments-api 接入令牌桶限流。', tool_calls: [] }),
  ].join('\n'));

  // 4) Qoder (plus removable session to test deletion reclamation)
  writeFile('qoder/proj-b/q-sess-1.jsonl', [
    JSON.stringify({ type: 'user', timestamp: '2026-12-21T02:00:00Z', cwd: '/work/payments-api', message: { role: 'user', content: '检查风控规则的灰度发布策略（中a混排用例 ж）' } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-12-21T02:02:00Z', cwd: '/work/payments-api', message: { role: 'assistant', content: [{ type: 'text', text: '已确认风控灰度配置正常。' }] } }),
  ].join('\n'));
  const removableSession = writeFile('qoder/proj-b/q-temp-del.jsonl', [
    JSON.stringify({ type: 'user', timestamp: '2026-12-21T02:10:00Z', cwd: '/work/payments-api', message: { role: 'user', content: '临时会话待删除标记_UNIQUE_DEL' } }),
  ].join('\n'));

  // 5) DSH (multi-frame zstd)
  writeFile('dsh/ws-1/dsh-s1/session.v4.jsonl.zstd', multiZstd);

  // 6) WorkBuddy
  writeFile('workbuddy/proj-c/wb-sess-1.jsonl', [
    JSON.stringify({ type: 'ai-title', timestamp: 1766280000000, aiTitle: '核对对账单差异', cwd: '/work/payments-api' }),
    JSON.stringify({ type: 'message', role: 'user', timestamp: 1766280001000, cwd: '/work/payments-api', content: [{ type: 'input_text', text: '查一下对账单异步补偿队列' }] }),
    JSON.stringify({ type: 'message', role: 'assistant', timestamp: 1766280002000, cwd: '/work/payments-api', content: [{ type: 'output_text', text: '补偿队列每 5 分钟重试一次。' }] }),
  ].join('\n'));

  // 7) Cursor (realistic workspaceStorage state.vscdb metadata + globalStorage cursorDiskKV bubbleId:*)
  writeFile('cursor/workspaceStorage/ws-cursor-1/workspace.json', JSON.stringify({ folder: 'file:///work/payments-api' }));
  const cursorWsDbPath = path.join(tmpRoot, 'cursor', 'workspaceStorage', 'ws-cursor-1', 'state.vscdb');
  const cdb = new DatabaseSync(cursorWsDbPath);
  try {
    cdb.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
    const insCursor = cdb.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)');
    insCursor.run('aiService.prompts', JSON.stringify([
      { text: 'Cursor 排查分布式锁续期失败，密码：CursorSecret999', timestamp: 1766290000000 },
    ]));
    insCursor.run('composer.composerData', JSON.stringify({
      allComposers: [
        {
          composerId: 'comp-lock-1',
          name: '分布式锁续期排查',
          createdAt: 1766290001000,
          lastUpdatedAt: 1766290005000,
        },
      ],
    }));
  } finally {
    cdb.close();
  }
  const cursorGlobalDbPath = path.join(tmpRoot, 'cursor', 'globalStorage', 'state.vscdb');
  fs.mkdirSync(path.dirname(cursorGlobalDbPath), { recursive: true });
  const gdb = new DatabaseSync(cursorGlobalDbPath);
  try {
    gdb.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)');
    const insKv = gdb.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)');
    insKv.run('composerData:comp-lock-1', JSON.stringify({
      _v: 3,
      composerId: 'comp-lock-1',
      name: '分布式锁续期排查',
      createdAt: 1766290001000,
      lastUpdatedAt: 1766290005000,
      fullConversationHeadersOnly: [
        { bubbleId: 'b-1', type: 1 },
        { bubbleId: 'b-2', type: 2 },
      ],
    }));
    insKv.run('bubbleId:comp-lock-1:b-1', JSON.stringify({
      _v: 3,
      type: 1,
      text: '检查 Redisson watchdog 续期配置，密钥＝BubbleSecret888',
      createdAt: 1766290002000,
    }));
    insKv.run('bubbleId:comp-lock-1:b-2', JSON.stringify({
      _v: 3,
      type: 2,
      text: '已修复 payments-api 的锁超时参数，改了 src/lock.mjs。',
      createdAt: 1766290005000,
    }));
  } finally {
    gdb.close();
  }

  // 7) Synthetic Obsidian Knowledge Base (including 120 KB note, ..hidden.md edge case, and sibling vault-evil outside root)
  const kbDistilled = writeFile('vault/02_Distilled/idempotency.md', '# 幂等性设计规范\n\n所有写接口必须携带幂等键并落地唯一索引（中a混排标记 ж）。\n密码：NeverLeakMe123\n');
  const kbDotHidden = writeFile('vault/02_Distilled/..hidden.md', '# 点开头合法笔记\n验证 rel !== ".." 不会误拦。\n');
  const siblingEvil = writeFile('vault-evil/secret.md', '# 兄弟目录越界文件\n不应被 note_read 放行。\n');
  const midPadding = 'padding line for large markdown document testing\n'.repeat(1200);
  writeFile('vault/02_Distilled/large-gotchas.md', `# 大型踩坑全集\n\n${midPadding}\n核心中段隐藏线索_MIDDLE_MARKER_998\n${midPadding}\n`);
  const kbPayWiki = writeFile('vault/05_Projects/pay-wiki/pitfalls.md', '# Payments API 避坑指南\n\n超时重试必须区分可重试错误码。\n');
  const kbWebWiki = writeFile('vault/05_Projects/web-console/ui-pitfalls.md', '# Web Console 避坑指南\n\n超时重试与前端表格虚拟滚动注意点。\n');
  // Tiny-truncation KB: 4000-char limit keeps head verbatim but splices a marker before the tail
  const tailPad = '说明文字填充行用于触发截断\n'.repeat(300);
  writeFile('vault-small/small-trunc.md', `# 小限制截断笔记\n开头定位_HEAD_MARKER_555\n${tailPad}末尾定位_TAIL_MARKER_777\n`);
  writeFile('vault/00_Templates/note-template.md', '# Template should be skipped\n');
  const removableNote = writeFile('vault/02_Distilled/temp-note.md', '# 临时笔记\n待删内容。\n');
  // Leading blank lines + multi-line PEM block must not shift match_line relative to the real file:
  // marker sits on real file line 10 after the 4-line PEM block is line-preservingly redacted.
  writeFile('vault/02_Distilled/line-aligned.md', [
    '',
    '',
    '# 行号对齐笔记',
    '',
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEAsamplebodyline1',
    'MIIEowIBAAKCAQEAsamplebodyline2',
    '-----END RSA PRIVATE KEY-----',
    '',
    '秘密块之后的定位标记_LINE_ALIGN_OK',
    '',
  ].join('\n'));

  const dbPath = path.join(tmpRoot, 'data', 'test-memory.db');
  const cfgPath = writeFile('config.json', JSON.stringify({
    dbPath,
    syncTtlMs: 60000,
    enabledTools: ['claude-code', 'codex', 'antigravity', 'qoder', 'dsh', 'workbuddy', 'cursor'],
    toolPaths: {
      'claude-code': { sessionsDir: path.join(tmpRoot, 'claude'), noteDirs: [], noteFiles: [] },
      codex: { sessionsDir: path.join(tmpRoot, 'codex'), noteDirs: [], noteFiles: [] },
      antigravity: { sessionsDir: path.join(tmpRoot, 'antigravity'), noteDirs: [], noteFiles: [] },
      qoder: { sessionsDirs: [path.join(tmpRoot, 'qoder')], noteDirs: [], noteFiles: [] },
      dsh: { sessionsDir: path.join(tmpRoot, 'dsh'), noteDirs: [], noteFiles: [] },
      workbuddy: { sessionsDir: path.join(tmpRoot, 'workbuddy'), noteDirs: [], noteFiles: [] },
      cursor: { sessionsDir: path.join(tmpRoot, 'cursor', 'workspaceStorage'), noteDirs: [], noteFiles: [] },
    },
    knownRepos: ['payments-api', 'web-console'],
    repoAliases: { 'pay-wiki': 'payments-api' },
    knowledgeBases: [
      {
        path: path.join(tmpRoot, 'vault'),
        defaultSource: 'kb-index',
        skipDirs: ['.git', '.obsidian'],
        skipFilenameContains: ['template'],
        rules: [
          { prefix: '02_Distilled/', source: 'kb-distilled' },
          { prefix: '05_Projects/', source: 'kb-repo-wiki' },
        ],
      },
      {
        path: path.join(tmpRoot, 'vault-small'),
        defaultSource: 'kb-small',
        maxChars: 4000,
      },
    ],
  }, null, 2));

  // Verify initial full sync + deletion reclamation + byte-offset tail append + partial-line safety + rewrite fallback
  const cfg = loadConfig(cfgPath);
  const s1 = syncAll({ config: cfg, full: true });
  assert.equal(s1.errors, 0);
  assert.equal(s1.updatedSessions, 8);
  assert.equal(s1.updatedNotes, 8); // template skipped!

  // Tail-append test: append 1 complete turn + 1 half-written incomplete JSON line to q-sess-1.jsonl
  const qSessPath = path.join(tmpRoot, 'qoder', 'proj-b', 'q-sess-1.jsonl');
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

  // Complete the half-written line and sync again
  fs.appendFileSync(qSessPath, partialLineTail);
  const sTail2 = syncAll({ config: cfg, full: false });
  assert.equal(sTail2.tailAppendedSessions, 1);
  assert.equal(sTail2.insertedEvents, 1, 'Completed trailing line must be appended on next sync');

  // >4 KB session file: verify tail_hash catches mid-file rewrite beyond byte 4096 while head stays identical (I4)
  const bigPrefix = JSON.stringify({ type: 'user', timestamp: '2026-12-21T03:00:00Z', cwd: '/work/payments-api', message: { role: 'user', content: 'HEAD_STAYS_SAME_' + 'X'.repeat(4500) } });
  const bigLine2Orig = JSON.stringify({ type: 'assistant', timestamp: '2026-12-21T03:01:00Z', cwd: '/work/payments-api', message: { role: 'assistant', content: [{ type: 'text', text: 'MID_ORIGINAL_CONTENT_' + 'Y'.repeat(500) }] } });
  const bigPath = writeFile('qoder/proj-b/q-big-tail.jsonl', `${bigPrefix}\n${bigLine2Orig}\n`);
  const sBig1 = syncAll({ config: cfg, full: false });
  assert.equal(sBig1.updatedSessions, 1);

  // Rewrite line 2 (past 4 KB, so head_hash is identical!) and grow file -> tail_hash mismatch MUST trigger full re-parse
  const bigLine2Rewritten = JSON.stringify({ type: 'assistant', timestamp: '2026-12-21T03:02:00Z', cwd: '/work/payments-api', message: { role: 'assistant', content: [{ type: 'text', text: 'MID_REWRITTEN_DETECTED_OK_' + 'Z'.repeat(800) }] } });
  fs.writeFileSync(bigPath, `${bigPrefix}\n${bigLine2Rewritten}\n`);
  const sBig2 = syncAll({ config: cfg, full: false });
  assert.equal(sBig2.tailAppendedSessions, 0, 'Mid-file (>4KB) rewrite must invalidate tail_hash and fall back to full re-parse');
  assert.equal(sBig2.updatedSessions, 1);

  // Rewrite-fallback test: rewrite codex file from byte 0 (changes head_hash) with larger size -> must full re-parse
  const codexSessPath = path.join(tmpRoot, 'codex', '2026', '12', '20', 'rollout-cx-1.jsonl');
  fs.writeFileSync(codexSessPath, [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-12-20T09:00:00Z', payload: { cwd: '/work/web-console' } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-12-20T09:00:05Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '重写后保留虚拟滚动性能指标并追加更多说明文字确保文件更长' }] } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-12-20T09:01:00Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已完成 web-console 虚拟滚动重构与重写回退校验_REWRITE_OK。' }] } }),
  ].join('\n'));
  const sRewrite = syncAll({ config: cfg, full: false });
  assert.equal(sRewrite.tailAppendedSessions, 0, 'Head-hash mismatch must fall back to full re-parse');
  assert.equal(sRewrite.updatedSessions, 1);

  fs.unlinkSync(removableSession);
  fs.unlinkSync(removableNote);
  // Test session file move/rename across project dirs: moved session must NOT be deleted in the same sync pass (I3)
  const movedFrom = path.join(tmpRoot, 'claude', 'proj-a', 'cc-sess-1.jsonl');
  const movedTo = path.join(tmpRoot, 'claude', 'proj-renamed', 'cc-sess-1.jsonl');
  fs.mkdirSync(path.dirname(movedTo), { recursive: true });
  fs.renameSync(movedFrom, movedTo);

  const s2 = syncAll({ config: cfg, full: false });
  assert.equal(s2.deletedSessions, 1, 'Deleted session file must be reclaimed (and moved session preserved)');
  assert.equal(s2.deletedNotes, 1, 'Deleted note file must be reclaimed');

  // Inject out-of-root rogue note records (config.json & sibling /vault-evil) directly into DB to verify note_read realpath sandbox
  const rogueDb = openWriteDb(dbPath);
  try {
    const ins = rogueDb.prepare(`
      INSERT INTO notes (note_uid, source, title, repo, file_path, updated_at, file_mtime_ms, file_size, content)
      VALUES (?, 'kb-index', 'rogue', '', ?, '2026-12-21T00:00:00Z', 1, 10, 'rogue')
    `);
    ins.run('rogue:cfg', cfgPath);
    ins.run('rogue:sibling', siblingEvil);
  } finally {
    rogueDb.close();
  }

  // ================= 3. MCP STDIO PROTOCOL & SECURITY TESTS =================
  console.log('--- 3. MCP stdio protocol & security tests ---');

  const child = spawn(process.execPath, ['--no-warnings', cliPath, 'serve'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, LOCAL_MEMORY_CONFIG: cfgPath },
  });

  let stderrBuf = '';
  child.stderr.on('data', (d) => { stderrBuf += d.toString(); });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch {
      throw new Error(`Invalid JSON on stdout: ${line}`);
    }
    const key = msg.id === null ? '__null__' : msg.id;
    const p = pending.get(key);
    if (p) { pending.delete(key); p.resolve(msg); }
  });

  let nextId = 1;
  const rpc = (method, params = {}) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout: ${method}`)); }, 15000);
      pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); } });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  };
  const sendRawNull = (raw) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete('__null__'); reject(new Error(`Timeout raw: ${raw}`)); }, 10000);
    pending.set('__null__', { resolve: (v) => { clearTimeout(timer); resolve(v); } });
    child.stdin.write(raw + '\n');
  });
  const parseTool = (resp) => {
    assert.ok(resp.result, `Expected result, got ${JSON.stringify(resp)}`);
    const text = resp.result.content[0].text;
    return { isError: resp.result.isError, raw: text, data: resp.result.isError ? null : JSON.parse(text) };
  };

  try {
    // Malformed JSON -> -32700; batch array -> -32600
    assert.equal((await sendRawNull('{broken')).error.code, -32700);
    assert.equal((await sendRawNull('[{"jsonrpc":"2.0","id":1,"method":"ping"}]')).error.code, -32600);

    // Protocol version negotiation
    const initBad = await rpc('initialize', { protocolVersion: '9999-99-99', capabilities: {} });
    assert.equal(initBad.result.protocolVersion, '2025-06-18', 'Unknown protocolVersion should fall back to latest supported');
    const initOk = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
    assert.equal(initOk.result.protocolVersion, '2025-03-26');
    const pkgVersion = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8')).version;
    assert.equal(initOk.result.serverInfo.version, pkgVersion, 'MCP serverInfo.version must match package.json');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    assert.equal((await rpc('tools/call', { name: 'no_such_tool', arguments: {} })).error.code, -32602);
    assert.equal((await rpc('no/such/method', {})).error.code, -32601);

    // Every tool must declare explicit boolean annotations (MCP hosts and directories rely on them)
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

    // Status: all 7 agents present (including Cursor)!
    const status = parseTool(await rpc('tools/call', { name: 'memory_status', arguments: {} }));
    assert.equal(status.isError, false);
    const tools = status.data.sessions_by_tool.map((r) => r.tool).sort();
    assert.deepEqual(tools, ['antigravity', 'claude-code', 'codex', 'cursor', 'dsh', 'qoder', 'workbuddy']);

    // Cursor adapter: search (globalStorage cursorDiskKV bubbleId:*), repo inference, read, and secret redaction
    const cursorHit = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'Redisson', tool: 'cursor' } }));
    assert.equal(cursorHit.data.count, 1);
    assert.equal(cursorHit.data.hits[0].tool, 'cursor');
    assert.equal(cursorHit.data.hits[0].repo, 'payments-api');
    const cursorRead = parseTool(await rpc('tools/call', { name: 'sessions_read', arguments: { session_uid: 'cursor:ws-cursor-1' } }));
    assert.equal(cursorRead.isError, false);
    assert.equal(cursorRead.data.events.length, 3);
    assert.ok(cursorRead.data.events.every((e) => !e.content.includes('CursorSecret999') && !e.content.includes('BubbleSecret888')), 'Cursor secrets must be redacted');

    // Deleted session must not appear
    const delSearch = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'UNIQUE_DEL' } }));
    assert.equal(delSearch.data.count, 0);

    // CJK >=3 char (FTS5 trigram) across DSH zstd
    const dshHit = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '分布式事务' } }));
    assert.equal(dshHit.data.mode, 'fts5-trigram');
    assert.equal(dshHit.data.count, 1);
    assert.equal(dshHit.data.hits[0].tool, 'dsh');

    // CJK <3 char bigram index path (风控 matches both user and assistant turns in Qoder fixture)
    const shortHit = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '风控' } }));
    assert.equal(shortHit.data.mode, 'fts5-bigram');
    assert.equal(shortHit.data.count, 2);
    assert.equal(shortHit.data.scanned_events, undefined, 'Indexed short search must not report a bounded scan');
    assert.ok(shortHit.data.hits.every((h) => h.tool === 'qoder'));

    // 1-char indexed search (unigram tokens)
    const oneCharHit = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '风' } }));
    assert.equal(oneCharHit.data.mode, 'fts5-bigram');
    assert.equal(oneCharHit.data.count, 2);

    // Mixed-script <3 char case-insensitive matching (中A -> 中a) AND non-ASCII Unicode folding (Ж -> ж)
    const mixedShort = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '中A' } }));
    assert.equal(mixedShort.data.mode, 'fts5-bigram');
    assert.equal(mixedShort.data.count, 1);
    const mixedFts = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '灰度发布 中A' } }));
    assert.equal(mixedFts.data.mode, 'fts5-trigram+bigram');
    assert.equal(mixedFts.data.count, 1);
    const mixedNote = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: '中A', source: 'kb-distilled' } }));
    assert.equal(mixedNote.data.count, 1);

    const unicodeShort = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'Ж' } }));
    assert.equal(unicodeShort.data.mode, 'fts5-bigram');
    assert.equal(unicodeShort.data.count, 1);
    const unicodeFts = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '灰度发布 Ж' } }));
    assert.equal(unicodeFts.data.mode, 'fts5-trigram+bigram');
    assert.equal(unicodeFts.data.count, 1);
    const unicodeNote = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: 'Ж', source: 'kb-distilled' } }));
    assert.equal(unicodeNote.data.count, 1);
    const unicodeNoteFts = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: '唯一索引 Ж', source: 'kb-distilled' } }));
    assert.equal(unicodeNoteFts.data.count, 1);

    // Symbol-containing short term falls back to bounded scan and preserves literal substring semantics
    const symbolShort = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '（中' } }));
    assert.equal(symbolShort.data.mode, 'short-term-scan');
    assert.equal(symbolShort.data.count, 1);

    // Short index follows tail append, rewrite replacement and deletion cleanup
    const tailShort = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '续读' } }));
    assert.equal(tailShort.data.mode, 'fts5-bigram');
    assert.equal(tailShort.data.count, 1);
    assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: '除标' } })).data.count, 0, 'Deleted session short tokens must be reclaimed');
    assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'ZZ' } })).data.count, 1, 'Rewritten content must be re-indexed');
    assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'YY' } })).data.count, 0, 'Replaced content short tokens must be dropped');

    // Verify short-term ordering uses idx_events_created without temp B-tree sort
    const eqp = parseTool(await rpc('tools/call', {
      name: 'sessions_query',
      arguments: {
        sql: 'EXPLAIN QUERY PLAN SELECT e.session_uid, s.tool FROM events e JOIN sessions s ON s.session_uid = e.session_uid ORDER BY e.created_at DESC LIMIT 30001',
      },
    }));
    assert.equal(eqp.isError, false);
    const planDetails = eqp.data.rows.map((r) => String(r.detail || '')).join(' | ');
    assert.match(planDetails, /idx_events_created/i, `Expected idx_events_created in query plan, got: ${planDetails}`);
    assert.ok(!/TEMP B-TREE/i.test(planDetails), `Must not use temp B-tree for short-term ORDER BY, got: ${planDetails}`);

    // Hyphenated repo search across Claude Code & Antigravity
    const repoHit = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'payments-api' } }));
    assert.ok(repoHit.data.count >= 2);

    // Tail-appended turns, rewrite fallback turns, and >4KB mid-rewrite detection must all work
    assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'TAIL_APPEND_OK' } })).data.count, 1);
    assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'PARTIAL_TAIL_OK' } })).data.count, 1);
    assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'REWRITE_OK' } })).data.count, 1);
    assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'MID_REWRITTEN_DETECTED_OK' } })).data.count, 1);
    assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'MID_ORIGINAL_CONTENT' } })).data.count, 0);

    // 120 KB large note middle content must be searchable with content_truncated === false
    const midNote = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: 'MIDDLE_MARKER_998', source: 'kb-distilled' } }));
    assert.equal(midNote.data.count, 1);
    assert.equal(midNote.data.notes[0].content_truncated, false);

    // NaN / invalid enum hardening
    const nanList = parseTool(await rpc('tools/call', { name: 'sessions_list', arguments: { limit: 'abc', until: '2026-12-22' } }));
    assert.equal(nanList.isError, false);
    assert.ok(nanList.data.count > 0 && nanList.data.count <= 20);
    assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_list', arguments: { tool: 'unknown-tool' } })).isError, true);

    // sessions_list cursor pagination walks every session exactly once
    const allList = parseTool(await rpc('tools/call', { name: 'sessions_list', arguments: { limit: 100 } }));
    assert.equal(allList.data.next_cursor, null, 'Single-page result must not return a next_cursor');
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
      assert.ok(listPages < 20, 'Cursor pagination must terminate');
    }
    assert.equal(seenUids.size, allList.data.count, 'Paginated walk must cover every session');
    assert.ok(listPages >= 2, 'limit=2 over the fixture sessions should require multiple pages');
    assert.equal(parseTool(await rpc('tools/call', { name: 'sessions_list', arguments: { cursor: 'not-a-cursor' } })).isError, true);

    // notes_search returns note_uid and 1-based match_line for precise note_read citations
    const notePos = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: '唯一索引', source: 'kb-distilled' } }));
    assert.equal(notePos.data.count, 1);
    assert.ok(notePos.data.notes[0].note_uid.startsWith('kb-distilled:'), `Expected note_uid, got: ${notePos.data.notes[0].note_uid}`);
    assert.equal(notePos.data.notes[0].match_line, 3, 'match_line must point to the line containing the first match');
    // match_line stays aligned with the real file despite leading blank lines and a multi-line redacted PEM block
    const alignPos = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: '秘密块之后的定位标记', source: 'kb-distilled' } }));
    assert.equal(alignPos.data.count, 1);
    assert.equal(alignPos.data.notes[0].match_line, 10, 'match_line must match raw file line numbering');
    // Truncated notes: head matches map exactly; tail matches past the synthetic marker report null
    const headPos = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: '大型踩坑', source: 'kb-distilled' } }));
    assert.equal(headPos.data.count, 1);
    assert.equal(headPos.data.notes[0].match_line, 1);
    const midPos = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: 'MIDDLE_MARKER_998', source: 'kb-distilled' } }));
    assert.equal(midPos.data.count, 1);
    assert.equal(midPos.data.notes[0].match_line, 1204, 'Non-truncated long notes must map to exact file lines');
    // Truly clipped note (maxChars=4000): head match maps exactly; tail match past the synthetic marker is null
    const truncHead = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: 'HEAD_MARKER_555', source: 'kb-small' } }));
    assert.equal(truncHead.data.count, 1);
    assert.equal(truncHead.data.notes[0].content_truncated, true);
    assert.equal(truncHead.data.notes[0].match_line, 2);
    const truncTail = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: 'TAIL_MARKER_777', source: 'kb-small' } }));
    assert.equal(truncTail.data.count, 1);
    assert.equal(truncTail.data.notes[0].match_line, null, 'Tail matches after the synthetic truncation marker cannot map to file lines');
    const listedNotes = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { source: 'kb-distilled', limit: 3 } }));
    assert.ok(listedNotes.data.notes.every((n) => typeof n.note_uid === 'string' && n.match_line === null));

    // sessions_read window bounding
    const rd = parseTool(await rpc('tools/call', { name: 'sessions_read', arguments: { session_uid: 'codex:rollout-cx-1', from_seq: 'bad', to_seq: 999999, max_chars: 'bad' } }));
    assert.equal(rd.isError, false);
    assert.ok(rd.data.window.to_seq <= 200);
    assert.ok(rd.data.events.some((e) => e.content.includes('虚拟滚动')));

    // Obsidian KB search + repo alias + secret redaction on note_read + real root-sandbox rejection
    const wikiHit = parseTool(await rpc('tools/call', { name: 'notes_search', arguments: { query: '避坑', source: 'kb-repo-wiki', repo: 'payments-api' } }));
    assert.equal(wikiHit.data.count, 1);

    const noteRead = parseTool(await rpc('tools/call', { name: 'note_read', arguments: { file_path: kbDistilled, start_line: 'bad', end_line: 20 } }));
    assert.equal(noteRead.isError, false);
    assert.ok(!noteRead.data.content.includes('NeverLeakMe123'), 'Secrets must be redacted in note_read');
    // Legal ..hidden.md inside vault must be allowed (M6)
    const dotRead = parseTool(await rpc('tools/call', { name: 'note_read', arguments: { file_path: kbDotHidden } }));
    assert.equal(dotRead.isError, false, 'Legal ..hidden.md inside allowed root must not be falsely blocked');
    // Out-of-root config.json AND same-prefix sibling /vault-evil must both be rejected
    const rogueRead = parseTool(await rpc('tools/call', { name: 'note_read', arguments: { file_path: cfgPath } }));
    assert.equal(rogueRead.isError, true);
    assert.match(rogueRead.raw, /Access denied/i, 'DB-injected out-of-root file must be blocked by realpath sandbox');
    const siblingRead = parseTool(await rpc('tools/call', { name: 'note_read', arguments: { file_path: siblingEvil } }));
    assert.equal(siblingRead.isError, true);
    assert.match(siblingRead.raw, /Access denied/i, 'Same-prefix sibling directory (/vault-evil) must be rejected');

    // sessions_query positive (replace + streaming has_more + PRAGMA) & 10 negative bypasses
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

    assert.equal(stderrBuf.trim(), '', `Expected clean stderr, got: ${stderrBuf}`);

    // Regression: unreadable/locked Cursor state.vscdb must NOT delete previously indexed session/events
    const cursorBackup = fs.readFileSync(cursorWsDbPath);
    try {
      fs.writeFileSync(cursorWsDbPath, 'NOT_A_VALID_SQLITE_DB_SIMULATING_LOCK_OR_CORRUPTION');
      const sCursorErr = syncAll({ config: cfg, full: false });
      assert.ok(sCursorErr.errors >= 1, 'Unreadable Cursor DB must record an error');
      const preserved = parseTool(await rpc('tools/call', { name: 'sessions_read', arguments: { session_uid: 'cursor:ws-cursor-1' } }));
      assert.equal(preserved.isError, false, 'Previously indexed Cursor session must be preserved on read error');
      assert.equal(preserved.data.events.length, 3, 'Previously indexed Cursor events must not be deleted on read error');
    } finally {
      fs.writeFileSync(cursorWsDbPath, cursorBackup);
    }

    // Regression: Cursor globalStorage WAL-only updates must trigger incremental re-sync
    const origGlobalMtime = fs.statSync(cursorGlobalDbPath).mtime;
    const gWal = new DatabaseSync(cursorGlobalDbPath);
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
      // Ensure main DB file mtime looks unchanged while -wal exists on disk
      fs.utimesSync(cursorGlobalDbPath, origGlobalMtime, origGlobalMtime);
      const sCursorWal = syncAll({ config: cfg, full: false });
      assert.equal(sCursorWal.errors, 0, 'Cursor WAL sync should succeed cleanly');
      const walHit = parseTool(await rpc('tools/call', { name: 'sessions_search', arguments: { query: 'CursorWalProbe' } }));
      assert.equal(walHit.data.count, 1, 'Cursor WAL-only update must be discovered and indexed');
      assert.equal(walHit.data.hits[0].tool, 'cursor');
    } finally {
      try { gWal.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;'); } catch {}
      try { gWal.close(); } catch {}
    }

    // Zero-KB & missing-KB-path regression: works cleanly with no Obsidian / no knowledgeBases
    const noKbDb = path.join(tmpRoot, 'data', 'no-kb.db');
    const noKbCfgPath = writeFile('no-kb-config.json', JSON.stringify({
      dbPath: noKbDb,
      syncTtlMs: 60000,
      enabledTools: ['claude-code'],
      toolPaths: {
        'claude-code': { sessionsDir: path.join(tmpRoot, 'claude'), noteDirs: [], noteFiles: [] },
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

    const missingKbCfgPath = writeFile('missing-kb-config.json', JSON.stringify({
      dbPath: path.join(tmpRoot, 'data', 'missing-kb.db'),
      syncTtlMs: 60000,
      enabledTools: ['claude-code'],
      toolPaths: {
        'claude-code': { sessionsDir: path.join(tmpRoot, 'claude'), noteDirs: [], noteFiles: [] },
      },
      knowledgeBases: [
        { path: path.join(tmpRoot, 'missing-obsidian-vault'), defaultSource: 'kb-note' },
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

    // CLI doctor reports a healthy fixture environment and exits 0
    const docRun = await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['--no-warnings', cliPath, 'doctor'], { env: { ...process.env, LOCAL_MEMORY_CONFIG: cfgPath } });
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
    assert.equal(doc.checks.find((c) => c.id === 'db').detail.events > 0, true);

    // Doctor treats multi-candidate sessionsDirs (e.g. qoder-cn / qoder) as ok when at least one is readable
    const multiCandidateDoc = runDoctor({
      ...cfg,
      enabledTools: ['qoder'],
      toolPaths: {
        qoder: {
          sessionsDirs: [path.join(tmpRoot, 'qoder'), path.join(tmpRoot, 'nonexistent-qoder')],
          noteDirs: [],
          noteFiles: [],
        },
      },
    });
    assert.equal(multiCandidateDoc.checks.find((c) => c.id === 'tools').status, 'ok');
    const badExistingPath = writeFile('not-a-dir.txt', 'placeholder');
    const badExistingDoc = runDoctor({
      ...cfg,
      enabledTools: ['qoder'],
      toolPaths: {
        qoder: {
          sessionsDirs: [path.join(tmpRoot, 'qoder'), badExistingPath],
          noteDirs: [],
          noteFiles: [],
        },
      },
    });
    assert.equal(badExistingDoc.checks.find((c) => c.id === 'tools').status, 'warn', 'Existing unreadable/non-dir sessionsDir must still warn');
    if (process.platform !== 'win32') {
      const enotdirDoc = runDoctor({
        ...cfg,
        enabledTools: ['qoder'],
        toolPaths: {
          qoder: {
            sessionsDirs: [path.join(tmpRoot, 'qoder'), path.join(badExistingPath, 'sub')],
            noteDirs: [],
            noteFiles: [],
          },
        },
      });
      assert.equal(enotdirDoc.checks.find((c) => c.id === 'tools').status, 'warn', 'Non-ENOENT stat failure (e.g. ENOTDIR/EACCES) must still warn');
    }
    const allMissingDoc = runDoctor({
      ...cfg,
      enabledTools: ['qoder'],
      toolPaths: {
        qoder: {
          sessionsDirs: [path.join(tmpRoot, 'missing-qoder-1'), path.join(tmpRoot, 'missing-qoder-2')],
          noteDirs: [],
          noteFiles: [],
        },
      },
    });
    assert.equal(allMissingDoc.checks.find((c) => c.id === 'tools').status, 'warn');

    // Schema v5 backfill: reopening a DB whose short index marker is missing rebuilds the index atomically
    const migPath = path.join(tmpRoot, 'data', 'migrate-v5.db');
    let migDb = openWriteDb(migPath);
    migDb.prepare(`INSERT INTO sessions (session_uid, tool, raw_id, source_path) VALUES ('mig:s1', 'qoder', 'mig', 'x')`).run();
    const migEventId = Number(migDb.prepare(`INSERT INTO events (session_uid, seq, role, content) VALUES ('mig:s1', 1, 'user', '迁移回填验证_ABC')`).run().lastInsertRowid);
    const migNoteId = Number(migDb.prepare(`INSERT INTO notes (note_uid, source, title, file_path, content) VALUES ('kb-note:mig', 'kb-note', '标题回填', 'mig.md', '正文回填测试')`).run().lastInsertRowid);
    migDb.exec(`DELETE FROM meta WHERE key = 'short_index_version'`);
    migDb.close();
    migDb = openWriteDb(migPath);
    try {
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
      try { migDb.close(); } catch {}
    }

    // ================= 4. OPTIONAL STRICT REPO ISOLATION TESTS =================
    console.log('--- 4. Optional strict repo isolation & negative security tests ---');
    assert.equal(status.data.strict_repo, false, 'strict_repo must default to false for backward compatibility');

    const runStrictMcp = async (extraEnv, fn) => {
      const sc = spawn(process.execPath, ['--no-warnings', cliPath, 'serve'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, LOCAL_MEMORY_CONFIG: cfgPath, ...extraEnv },
      });
      const srl = readline.createInterface({ input: sc.stdout });
      const sp = new Map();
      srl.on('line', (line) => {
        const msg = JSON.parse(line);
        const p = sp.get(msg.id);
        if (p) { sp.delete(msg.id); p.resolve(msg); }
      });
      let sid = 1;
      const srpc = (method, params = {}) => {
        const id = sid++;
        return new Promise((resolve, reject) => {
          const t = setTimeout(() => { sp.delete(id); reject(new Error(`Strict timeout: ${method}`)); }, 15000);
          sp.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); } });
          sc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });
      };
      try {
        await srpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
        sc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
        await fn(srpc);
      } finally {
        sc.stdin.end();
        sc.kill();
      }
    };

    // 4a. Strict mode without defaultRepo rejects missing repo
    await runStrictMcp({ LOCAL_MEMORY_STRICT_REPO: '1', LOCAL_MEMORY_DEFAULT_REPO: '' }, async (srpc) => {
      assert.equal(parseTool(await srpc('tools/call', { name: 'sessions_list', arguments: {} })).isError, true);
      assert.equal(parseTool(await srpc('tools/call', { name: 'sessions_search', arguments: { query: '虚拟滚动' } })).isError, true);
      assert.equal(parseTool(await srpc('tools/call', { name: 'notes_search', arguments: { query: '避坑' } })).isError, true);
      assert.equal(parseTool(await srpc('tools/call', { name: 'sessions_read', arguments: { session_uid: 'codex:rollout-cx-1' } })).isError, true);
      assert.equal(parseTool(await srpc('tools/call', { name: 'note_read', arguments: { file_path: kbPayWiki } })).isError, true);
    });

    // 4b. Strict mode with defaultRepo (resolved via repoAliases: pay-wiki -> payments-api)
    await runStrictMcp({ LOCAL_MEMORY_STRICT_REPO: '1', LOCAL_MEMORY_DEFAULT_REPO: 'pay-wiki' }, async (srpc) => {
      const st = parseTool(await srpc('tools/call', { name: 'memory_status', arguments: {} }));
      assert.equal(st.data.strict_repo, true);
      assert.equal(st.data.default_repo, 'payments-api');

      // sessions_list & sessions_search isolated to payments-api
      const sl = parseTool(await srpc('tools/call', { name: 'sessions_list', arguments: { limit: 50 } }));
      assert.equal(sl.isError, false);
      assert.ok(sl.data.count > 0);
      assert.ok(sl.data.sessions.every((s) => s.repo === 'payments-api'), 'Strict sessions_list must only return active repo');

      const ssBlocked = parseTool(await srpc('tools/call', { name: 'sessions_search', arguments: { query: '虚拟滚动' } }));
      assert.equal(ssBlocked.data.count, 0, 'Strict sessions_search must not leak web-console sessions');
      const ssCross = parseTool(await srpc('tools/call', { name: 'sessions_search', arguments: { query: '虚拟滚动', cross_repo: true } }));
      assert.ok(ssCross.data.count >= 2 && ssCross.data.hits.every((h) => h.repo === 'web-console'), 'Explicit cross_repo=true must allow cross-project search');
      // defaultRepo pins the instance: explicit repo overrides are rejected unless cross_repo=true (aliases of the pinned repo still work)
      const ssPinnedRepo = parseTool(await srpc('tools/call', { name: 'sessions_search', arguments: { query: '虚拟滚动', repo: 'web-console' } }));
      assert.equal(ssPinnedRepo.isError, true, 'Explicit repo override must be rejected when defaultRepo pins strict mode');
      assert.match(ssPinnedRepo.raw, /pinned to \"payments-api\"/i);
      const slPinnedRepo = parseTool(await srpc('tools/call', { name: 'sessions_list', arguments: { repo: 'web-console' } }));
      assert.equal(slPinnedRepo.isError, true, 'sessions_list must also reject repo overrides');
      const ssSameAliasRepo = parseTool(await srpc('tools/call', { name: 'sessions_search', arguments: { query: '灰度发布', repo: 'pay-wiki' } }));
      assert.equal(ssSameAliasRepo.isError, false, 'Alias resolving to the pinned repo must be accepted');

      // notes_search includes active repo + global by default, excludes other repos
      const nsDef = parseTool(await srpc('tools/call', { name: 'notes_search', arguments: { query: '超时重试' } }));
      assert.equal(nsDef.data.count, 1);
      assert.equal(nsDef.data.notes[0].repo, 'payments-api');
      const nsWithGlobal = parseTool(await srpc('tools/call', { name: 'notes_search', arguments: { query: '唯一索引' } }));
      assert.equal(nsWithGlobal.data.count, 1, 'Strict notes_search must include unscoped/global notes by default');
      const nsNoGlobal = parseTool(await srpc('tools/call', { name: 'notes_search', arguments: { query: '唯一索引', include_global: false } }));
      assert.equal(nsNoGlobal.data.count, 0, 'include_global=false must exclude global notes');
      const nsCross = parseTool(await srpc('tools/call', { name: 'notes_search', arguments: { query: '超时重试', cross_repo: true } }));
      assert.equal(nsCross.data.count, 2, 'cross_repo=true must return notes from all repos');

      // sessions_read & note_read cross-repo guards
      const srDenied = parseTool(await srpc('tools/call', { name: 'sessions_read', arguments: { session_uid: 'codex:rollout-cx-1' } }));
      assert.equal(srDenied.isError, true);
      assert.match(srDenied.raw, /Access denied in strict repo mode/i);
      const srCross = parseTool(await srpc('tools/call', { name: 'sessions_read', arguments: { session_uid: 'codex:rollout-cx-1', cross_repo: true } }));
      assert.equal(srCross.isError, false);

      const nrOkGlobal = parseTool(await srpc('tools/call', { name: 'note_read', arguments: { file_path: kbDistilled } }));
      assert.equal(nrOkGlobal.isError, false, 'Global note must remain readable in strict mode');
      const nrNoGlobal = parseTool(await srpc('tools/call', { name: 'note_read', arguments: { file_path: kbDistilled, include_global: false } }));
      assert.equal(nrNoGlobal.isError, true, 'note_read with include_global=false must reject global notes in strict mode');
      assert.match(nrNoGlobal.raw, /include_global=false/i);
      const nrOkOwn = parseTool(await srpc('tools/call', { name: 'note_read', arguments: { file_path: kbPayWiki } }));
      assert.equal(nrOkOwn.isError, false);
      const nrDenied = parseTool(await srpc('tools/call', { name: 'note_read', arguments: { file_path: kbWebWiki } }));
      assert.equal(nrDenied.isError, true);
      assert.match(nrDenied.raw, /Access denied in strict repo mode/i);
      const nrCross = parseTool(await srpc('tools/call', { name: 'note_read', arguments: { file_path: kbWebWiki, cross_repo: true } }));
      assert.equal(nrCross.isError, false);

      // sessions_query disabled by default in strict mode
      const sqDenied = parseTool(await srpc('tools/call', { name: 'sessions_query', arguments: { sql: 'SELECT COUNT(*) AS c FROM sessions' } }));
      assert.equal(sqDenied.isError, true);
      assert.match(sqDenied.raw, /disabled in strict repo mode/i);
    });

    // 4c. Opt-in allowQueryInStrictRepo enables sessions_query
    await runStrictMcp({
      LOCAL_MEMORY_STRICT_REPO: '1',
      LOCAL_MEMORY_DEFAULT_REPO: 'payments-api',
      LOCAL_MEMORY_ALLOW_QUERY_IN_STRICT_REPO: '1',
    }, async (srpc) => {
      const sqAllowed = parseTool(await srpc('tools/call', { name: 'sessions_query', arguments: { sql: 'SELECT COUNT(*) AS c FROM sessions' } }));
      assert.equal(sqAllowed.isError, false);
    });

    console.log('\nALL ISOLATED 7-AGENT, KB, PROTOCOL, STRICT-REPO & SECURITY TESTS PASSED!');
  } finally {
    child.stdin.end();
    child.kill();
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
