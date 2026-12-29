// Shared isolated test fixtures & MCP stdio client helpers for node:test suites.
// Always operates inside os.tmpdir() and never touches real user databases or configs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');
export const CLI_PATH = path.join(REPO_ROOT, 'bin', 'cli.mjs');

export function buildSampleMultiZstd() {
  const f1 = zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"dsh-s1","cwd":"/work/payments-api","createdAt":1760000000000}\n'));
  const f2 = zlib.zstdCompressSync(Buffer.from('{"type":"user/message","time":1760000001000,"data":{"content":[{"type":"text","text":"排查分布式事务幂等键冲突"}]}}\n'));
  const f3 = zlib.zstdCompressSync(Buffer.from('{"type":"assistant/message","time":1760000002000,"data":{"message":{"content":[{"type":"text","text":"已定位到 payments-api 的幂等键冲突"}]}}}\n'));
  return Buffer.concat([f1, f2, f3]);
}

export function createIsolatedFixture() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'local-memory-test-'));
  const writeFile = (rel, content) => {
    const p = path.join(tmpRoot, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
    return p;
  };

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

  // 4) Qoder (+ removable session)
  writeFile('qoder/proj-b/q-sess-1.jsonl', [
    JSON.stringify({ type: 'user', timestamp: '2026-12-21T02:00:00Z', cwd: '/work/payments-api', message: { role: 'user', content: '检查风控规则的灰度发布策略（中a混排用例 ж）' } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-12-21T02:02:00Z', cwd: '/work/payments-api', message: { role: 'assistant', content: [{ type: 'text', text: '已确认风控灰度配置正常。' }] } }),
  ].join('\n'));
  const removableSession = writeFile('qoder/proj-b/q-temp-del.jsonl', [
    JSON.stringify({ type: 'user', timestamp: '2026-12-21T02:10:00Z', cwd: '/work/payments-api', message: { role: 'user', content: '临时会话待删除标记_UNIQUE_DEL' } }),
  ].join('\n'));

  // 5) DSH (multi-frame zstd)
  writeFile('dsh/ws-1/dsh-s1/session.v4.jsonl.zstd', buildSampleMultiZstd());

  // 6) WorkBuddy
  writeFile('workbuddy/proj-c/wb-sess-1.jsonl', [
    JSON.stringify({ type: 'ai-title', timestamp: 1766280000000, aiTitle: '核对对账单差异', cwd: '/work/payments-api' }),
    JSON.stringify({ type: 'message', role: 'user', timestamp: 1766280001000, cwd: '/work/payments-api', content: [{ type: 'input_text', text: '查一下对账单异步补偿队列' }] }),
    JSON.stringify({ type: 'message', role: 'assistant', timestamp: 1766280002000, cwd: '/work/payments-api', content: [{ type: 'output_text', text: '补偿队列每 5 分钟重试一次。' }] }),
  ].join('\n'));

  // 7) Cursor (workspaceStorage state.vscdb metadata + globalStorage cursorDiskKV bubbleId:*)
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

  // Synthetic Markdown/Obsidian Knowledge Base
  const kbDistilled = writeFile('vault/02_Distilled/idempotency.md', '# 幂等性设计规范\n\n所有写接口必须携带幂等键并落地唯一索引（中a混排标记 ж）。\n密码：NeverLeakMe123\n');
  const kbDotHidden = writeFile('vault/02_Distilled/..hidden.md', '# 点开头合法笔记\n验证 rel !== ".." 不会误拦。\n');
  const siblingEvil = writeFile('vault-evil/secret.md', '# 兄弟目录越界文件\n不应被 note_read 放行。\n');
  const midPadding = 'padding line for large markdown document testing\n'.repeat(1200);
  writeFile('vault/02_Distilled/large-gotchas.md', `# 大型踩坑全集\n\n${midPadding}\n核心中段隐藏线索_MIDDLE_MARKER_998\n${midPadding}\n`);
  const kbPayWiki = writeFile('vault/05_Projects/pay-wiki/pitfalls.md', '# Payments API 避坑指南\n\n超时重试必须区分可重试错误码。\n');
  const kbWebWiki = writeFile('vault/05_Projects/web-console/ui-pitfalls.md', '# Web Console 避坑指南\n\n超时重试与前端表格虚拟滚动注意点。\n');
  const tailPad = '说明文字填充行用于触发截断\n'.repeat(300);
  writeFile('vault-small/small-trunc.md', `# 小限制截断笔记\n开头定位_HEAD_MARKER_555\n${tailPad}末尾定位_TAIL_MARKER_777\n`);
  writeFile('vault/00_Templates/note-template.md', '# Template should be skipped\n');
  const removableNote = writeFile('vault/02_Distilled/temp-note.md', '# 临时笔记\n待删内容。\n');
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

  const cleanup = () => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  };

  return {
    tmpRoot,
    writeFile,
    dbPath,
    cfgPath,
    removableSession,
    removableNote,
    cursorWsDbPath,
    cursorGlobalDbPath,
    kbDistilled,
    kbDotHidden,
    siblingEvil,
    kbPayWiki,
    kbWebWiki,
    cleanup,
  };
}

export function parseToolResult(resp) {
  assert.ok(resp.result, `Expected result, got ${JSON.stringify(resp)}`);
  const text = resp.result.content[0].text;
  return { isError: resp.result.isError, raw: text, data: resp.result.isError ? null : JSON.parse(text) };
}

export async function withMcpClient(cfgPath, extraEnv, fn) {
  const child = spawn(process.execPath, ['--no-warnings', CLI_PATH, 'serve'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, LOCAL_MEMORY_CONFIG: cfgPath, ...extraEnv },
  });

  const exitPromise = new Promise((resolve) => {
    child.once('close', () => resolve());
    child.once('error', () => resolve());
  });

  let stderrBuf = '';
  child.stderr.on('data', (d) => { stderrBuf += d.toString(); });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch {
      const err = new Error(`Invalid JSON on stdout: ${line}`);
      for (const p of pending.values()) {
        p.reject(err);
      }
      pending.clear();
      return;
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
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  };
  const sendRawNull = (raw) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete('__null__'); reject(new Error(`Timeout raw: ${raw}`)); }, 10000);
    pending.set('__null__', {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    child.stdin.write(raw + '\n');
  });
  const notify = (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }) + '\n');
  };

  try {
    await fn({ rpc, sendRawNull, notify, parseTool: parseToolResult, getStderr: () => stderrBuf });
  } finally {
    rl.close();
    try { child.stdin.end(); } catch {}
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
    await Promise.race([
      exitPromise,
      new Promise((resolve) => {
        const t = setTimeout(resolve, 3000);
        t.unref();
      }),
    ]);
  }
}
