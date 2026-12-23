// Incremental 6-agent + configurable Markdown/Obsidian KB ingestor.
// Supported agents: claude-code, codex, antigravity, qoder, dsh (multi-frame zstd), workbuddy.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { openWriteDb, openReadDb, ensureDbDir } from './schema.mjs';
import {
  MAX_NOTE_FILE_BYTES,
  redactSecrets,
  cleanInjectedNoise,
  clipText,
  inferRepo,
  extractFileMentions,
  toIsoTime,
  maxIso,
  normalizePathKey,
} from './redact.mjs';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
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

function safeLstat(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function pathHash8(p) {
  return crypto.createHash('sha1').update(normalizePathKey(p)).digest('hex').slice(0, 8);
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

// Multi-frame zstd decoder (Node 22 zlib.zstdDecompressSync stops after frame 1).
export function decodeMultiFrameZstd(buf) {
  const starts = [];
  let pos = 0;
  while (pos < buf.length) {
    const idx = buf.indexOf(ZSTD_MAGIC, pos);
    if (idx === -1) break;
    starts.push(idx);
    pos = idx + 4;
  }
  if (!starts.length) {
    throw new Error('Not a valid zstd stream (missing zstd frame magic)');
  }
  starts.push(buf.length);

  const chunks = [];
  let okFrames = 0;
  let failedFrames = 0;
  let i = 0;
  while (i < starts.length - 1) {
    let decoded = null;
    let nextIdx = i + 1;
    const maxProbe = Math.min(starts.length, i + 64);
    while (nextIdx < maxProbe) {
      try {
        decoded = zlib.zstdDecompressSync(buf.subarray(starts[i], starts[nextIdx]));
        break;
      } catch {
        nextIdx++;
      }
    }
    if (decoded) {
      chunks.push(decoded);
      okFrames += 1;
      i = nextIdx;
    } else {
      failedFrames += 1;
      i += 1;
    }
  }
  if (okFrames === 0) {
    throw new Error(`Failed to decode any zstd frames (failed=${failedFrames})`);
  }
  return { text: Buffer.concat(chunks).toString('utf8'), okFrames, failedFrames };
}

function extractTextFromContentBlocks(content, includeToolUse = true) {
  if (!content) return { text: '', tools: [] };
  if (typeof content === 'string') return { text: content, tools: [] };
  if (!Array.isArray(content)) {
    if (typeof content === 'object' && typeof content.text === 'string') {
      return { text: content.text, tools: [] };
    }
    return { text: '', tools: [] };
  }

  const texts = [];
  const tools = [];
  for (const item of content) {
    if (!item) continue;
    if (typeof item === 'string') {
      texts.push(item);
      continue;
    }
    const t = item.type || '';
    if (t === 'text' || t === 'input_text' || t === 'output_text') {
      if (item.text) texts.push(item.text);
    } else if (t === 'tool_use' && includeToolUse) {
      const name = item.name || 'tool';
      tools.push(name);
      const inp = item.input || item.arguments;
      if (inp && typeof inp === 'object') {
        const hint = inp.path || inp.file_path || inp.Path || inp.command || inp.CommandLine || inp.query || '';
        if (hint) texts.push(`[tool:${name}] ${String(hint).slice(0, 260)}`);
      }
    }
  }
  return { text: texts.join('\n').trim(), tools };
}

function findLastAssistant(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].role === 'assistant') return events[i];
  }
  return null;
}

function finalizeSession(tool, rawId, filePath, stat, { cwd, title, startedAt, updatedAt, turnCount, events }, cfg, warnings = []) {
  const allText = events.slice(0, 15).map((e) => e.content + ' ' + e.files_touched).join(' ');
  const repo = inferRepo(cwd, allText, cfg);
  const lastAssistant = findLastAssistant(events);
  const preview = [title, lastAssistant ? lastAssistant.content.replace(/\s+/g, ' ').slice(0, 160) : '']
    .filter(Boolean)
    .join(' | ');

  return {
    session: {
      session_uid: `${tool}:${rawId}`,
      tool,
      raw_id: rawId,
      repo,
      cwd,
      title: title || rawId,
      preview: preview.slice(0, 320),
      started_at: startedAt || toIsoTime(stat.birthtimeMs || stat.mtimeMs),
      updated_at: updatedAt || toIsoTime(stat.mtimeMs),
      turn_count: turnCount,
      event_count: events.length,
      source_path: filePath,
      source_key: normalizePathKey(filePath),
      file_mtime_ms: Math.floor(stat.mtimeMs),
      file_size: stat.size,
    },
    events,
    warnings,
  };
}

function parseAntigravityFile(filePath, stat, cfg) {
  const convId = path.basename(path.dirname(path.dirname(path.dirname(filePath))));
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);

  const events = [];
  let seq = 0, startedAt = '', updatedAt = '', title = '', cwd = '', turnCount = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!cwd) {
      const maybeCwd = obj.cwd || obj.workspace || obj.rootPath || '';
      if (typeof maybeCwd === 'string' && maybeCwd) cwd = maybeCwd;
    }
    const createdAt = toIsoTime(obj.created_at);
    if (createdAt) {
      if (!startedAt || createdAt < startedAt) startedAt = createdAt;
      updatedAt = maxIso(updatedAt, createdAt);
    }
    const type = obj.type || '';

    if (type === 'USER_INPUT') {
      const { text } = extractTextFromContentBlocks(obj.content, false);
      const cleaned = redactSecrets(cleanInjectedNoise(text));
      if (!cleaned) continue;
      seq += 1;
      turnCount += 1;
      if (!title) title = cleaned.replace(/\s+/g, ' ').slice(0, 120);
      const mentions = extractFileMentions(cleaned);
      if (!cwd && mentions.length) cwd = path.dirname(mentions[0]);
      events.push({
        seq, role: 'user', event_type: type, created_at: createdAt,
        content: clipText(cleaned, 12000), tool_names: '', files_touched: mentions.join('\n'),
      });
    } else if (type === 'PLANNER_RESPONSE') {
      const { text } = extractTextFromContentBlocks(obj.content, false);
      const cleanedText = redactSecrets(cleanInjectedNoise(text));
      const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      const toolNames = toolCalls.map((c) => c?.name || c?.function?.name).filter(Boolean);
      const toolSummaries = [];
      for (const tc of toolCalls) {
        const name = tc?.name || tc?.function?.name || '';
        const argsStr = typeof tc?.arguments === 'string' ? tc.arguments : JSON.stringify(tc?.arguments || tc?.args || {});
        if (name && argsStr && argsStr !== '{}') {
          toolSummaries.push(`[tool:${name}] ${redactSecrets(argsStr).slice(0, 260)}`);
        }
      }
      const combined = [cleanedText, toolSummaries.join('\n')].filter(Boolean).join('\n').trim();
      if (!combined) continue;
      seq += 1;
      const mentions = extractFileMentions(combined);
      if (!cwd && mentions.length) cwd = path.dirname(mentions[0]);
      events.push({
        seq, role: 'assistant', event_type: type, created_at: createdAt,
        content: clipText(combined, 12000), tool_names: [...new Set(toolNames)].join(','), files_touched: mentions.join('\n'),
      });
    }
  }

  return finalizeSession('antigravity', convId, filePath, stat, { cwd, title, startedAt, updatedAt, turnCount, events }, cfg);
}

// Shared JSONL parser for Claude Code and Qoder (same Anthropic-style user/assistant message structure)
function parseAnthropicJsonlFile(tool, filePath, stat, cfg) {
  const rawId = path.basename(filePath, '.jsonl');
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);

  const events = [];
  let seq = 0, startedAt = '', updatedAt = '', title = '', cwd = '', turnCount = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!cwd && obj.cwd) cwd = obj.cwd;
    if (!cwd && obj.type === 'workspace-directories' && Array.isArray(obj.directories) && obj.directories[0]) {
      cwd = obj.directories[0];
    }
    const createdAt = toIsoTime(obj.timestamp);
    if (createdAt) {
      if (!startedAt || createdAt < startedAt) startedAt = createdAt;
      updatedAt = maxIso(updatedAt, createdAt);
    }

    if (obj.type === 'user') {
      const { text } = extractTextFromContentBlocks(obj.message?.content, false);
      const cleaned = redactSecrets(cleanInjectedNoise(text));
      if (!cleaned) continue;
      seq += 1;
      turnCount += 1;
      if (!title) title = cleaned.replace(/\s+/g, ' ').slice(0, 120);
      events.push({
        seq, role: 'user', event_type: 'user', created_at: createdAt,
        content: clipText(cleaned, 12000), tool_names: '', files_touched: extractFileMentions(cleaned).join('\n'),
      });
    } else if (obj.type === 'assistant') {
      const { text, tools } = extractTextFromContentBlocks(obj.message?.content, true);
      const cleaned = redactSecrets(cleanInjectedNoise(text));
      if (!cleaned) continue;
      seq += 1;
      events.push({
        seq, role: 'assistant', event_type: 'assistant', created_at: createdAt,
        content: clipText(cleaned, 12000), tool_names: [...new Set(tools)].join(','), files_touched: extractFileMentions(cleaned).join('\n'),
      });
    }
  }

  return finalizeSession(tool, rawId, filePath, stat, { cwd, title, startedAt, updatedAt, turnCount, events }, cfg);
}

// OpenAI Codex CLI session JSONL parser (~/.codex/sessions/**/rollout-*.jsonl)
function parseCodexFile(filePath, stat, cfg) {
  const rawId = path.basename(filePath, '.jsonl');
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);

  const events = [];
  let seq = 0, startedAt = '', updatedAt = '', title = '', cwd = '', turnCount = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const createdAt = toIsoTime(obj.timestamp || obj.created_at);
    if (createdAt) {
      if (!startedAt || createdAt < startedAt) startedAt = createdAt;
      updatedAt = maxIso(updatedAt, createdAt);
    }
    const type = obj.type || '';
    const payload = obj.payload || obj;

    if (type === 'session_meta') {
      if (payload.cwd) cwd = payload.cwd;
      continue;
    }

    if (type === 'response_item' && payload.type === 'message') {
      const role = payload.role === 'user' ? 'user' : payload.role === 'assistant' ? 'assistant' : '';
      if (!role) continue;
      const { text, tools } = extractTextFromContentBlocks(payload.content, true);
      const cleaned = redactSecrets(cleanInjectedNoise(text));
      if (!cleaned) continue;
      seq += 1;
      if (role === 'user') {
        turnCount += 1;
        if (!title) title = cleaned.replace(/\s+/g, ' ').slice(0, 120);
      }
      events.push({
        seq, role, event_type: `message:${role}`, created_at: createdAt,
        content: clipText(cleaned, 12000), tool_names: [...new Set(tools)].join(','), files_touched: extractFileMentions(cleaned).join('\n'),
      });
    } else if (type === 'response_item' && payload.type === 'function_call') {
      const name = payload.name || '';
      const args = typeof payload.arguments === 'string' ? payload.arguments : JSON.stringify(payload.arguments || {});
      if (!name) continue;
      const lineText = `[tool:${name}] ${redactSecrets(args).slice(0, 400)}`;
      seq += 1;
      events.push({
        seq, role: 'tool', event_type: 'function_call', created_at: createdAt,
        content: lineText, tool_names: name, files_touched: extractFileMentions(lineText).join('\n'),
      });
    } else if (type === 'event_msg' && (payload.type === 'user_message' || payload.type === 'agent_message')) {
      const role = payload.type === 'user_message' ? 'user' : 'assistant';
      const cleaned = redactSecrets(cleanInjectedNoise(payload.message || payload.text || ''));
      if (!cleaned) continue;
      seq += 1;
      if (role === 'user') {
        turnCount += 1;
        if (!title) title = cleaned.replace(/\s+/g, ' ').slice(0, 120);
      }
      events.push({
        seq, role, event_type: payload.type, created_at: createdAt,
        content: clipText(cleaned, 12000), tool_names: '', files_touched: extractFileMentions(cleaned).join('\n'),
      });
    }
  }

  return finalizeSession('codex', rawId, filePath, stat, { cwd, title, startedAt, updatedAt, turnCount, events }, cfg);
}

function parseDshFile(filePath, stat, cfg) {
  const dirName = path.basename(path.dirname(filePath));
  const buf = fs.readFileSync(filePath);
  const { text: raw, failedFrames } = decodeMultiFrameZstd(buf);
  const lines = raw.split(/\r?\n/);

  const events = [];
  let seq = 0, rawId = dirName, startedAt = '', updatedAt = '', title = '', cwd = '', turnCount = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const type = obj.type || '';
    const createdAt = toIsoTime(obj.time || obj.createdAt);
    if (createdAt) {
      if (!startedAt || createdAt < startedAt) startedAt = createdAt;
      updatedAt = maxIso(updatedAt, createdAt);
    }

    if (type === 'session') {
      if (obj.id) rawId = obj.id;
      if (obj.cwd) cwd = obj.cwd;
    } else if (type === 'session/title') {
      const t = obj.data?.title;
      if (t && typeof t === 'string') title = redactSecrets(t).trim().slice(0, 140);
    } else if (type === 'user/message') {
      const { text } = extractTextFromContentBlocks(obj.data?.content || obj.data?.message?.content, false);
      const cleaned = redactSecrets(cleanInjectedNoise(text));
      if (!cleaned) continue;
      seq += 1;
      turnCount += 1;
      if (!title) title = cleaned.replace(/\s+/g, ' ').slice(0, 120);
      events.push({
        seq, role: 'user', event_type: type, created_at: createdAt,
        content: clipText(cleaned, 12000), tool_names: '', files_touched: extractFileMentions(cleaned).join('\n'),
      });
    } else if (type === 'assistant/message') {
      const { text, tools } = extractTextFromContentBlocks(obj.data?.message?.content, true);
      const cleaned = redactSecrets(cleanInjectedNoise(text));
      if (!cleaned) continue;
      seq += 1;
      events.push({
        seq, role: 'assistant', event_type: type, created_at: createdAt,
        content: clipText(cleaned, 12000), tool_names: [...new Set(tools)].join(','), files_touched: extractFileMentions(cleaned).join('\n'),
      });
    } else if (type === 'tool/call') {
      const name = obj.data?.name || '';
      const args = typeof obj.data?.arguments === 'string' ? obj.data.arguments : JSON.stringify(obj.data?.arguments || {});
      if (!name) continue;
      const lineText = `[tool:${name}] ${redactSecrets(args).slice(0, 400)}`;
      seq += 1;
      events.push({
        seq, role: 'tool', event_type: type, created_at: createdAt,
        content: lineText, tool_names: name, files_touched: extractFileMentions(lineText).join('\n'),
      });
    } else if (type === 'compaction/summary') {
      const { text } = extractTextFromContentBlocks(obj.data?.summary, false);
      const cleaned = redactSecrets(text);
      if (!cleaned) continue;
      seq += 1;
      events.push({
        seq, role: 'summary', event_type: type, created_at: createdAt,
        content: clipText(cleaned, 12000), tool_names: '', files_touched: extractFileMentions(cleaned).join('\n'),
      });
    }
  }

  return finalizeSession(
    'dsh', rawId, filePath, stat,
    { cwd, title, startedAt, updatedAt, turnCount, events },
    cfg,
    failedFrames > 0 ? [`zstd_failed_frames=${failedFrames}`] : []
  );
}

function parseWorkBuddyFile(filePath, stat, cfg) {
  const rawId = path.basename(filePath, '.jsonl');
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);

  const events = [];
  let seq = 0, startedAt = '', updatedAt = '', title = '', cwd = '', turnCount = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!cwd && obj.cwd) cwd = obj.cwd;
    const createdAt = toIsoTime(obj.timestamp);
    if (createdAt) {
      if (!startedAt || createdAt < startedAt) startedAt = createdAt;
      updatedAt = maxIso(updatedAt, createdAt);
    }

    const type = obj.type || '';
    if (type === 'ai-title' && obj.aiTitle) {
      title = redactSecrets(String(obj.aiTitle)).trim().slice(0, 140);
    } else if (type === 'message') {
      const role = obj.role === 'user' ? 'user' : obj.role === 'assistant' ? 'assistant' : '';
      if (!role) continue;
      const { text, tools } = extractTextFromContentBlocks(obj.content, true);
      const cleaned = redactSecrets(cleanInjectedNoise(text));
      if (!cleaned) continue;
      seq += 1;
      if (role === 'user') {
        turnCount += 1;
        if (!title) title = cleaned.replace(/\s+/g, ' ').slice(0, 120);
      }
      events.push({
        seq, role, event_type: `message:${role}`, created_at: createdAt,
        content: clipText(cleaned, 12000), tool_names: [...new Set(tools)].join(','), files_touched: extractFileMentions(cleaned).join('\n'),
      });
    } else if (type === 'function_call') {
      const name = obj.name || '';
      const args = typeof obj.arguments === 'string' ? obj.arguments : JSON.stringify(obj.arguments || {});
      if (!name) continue;
      const lineText = `[tool:${name}] ${redactSecrets(args).slice(0, 400)}`;
      seq += 1;
      events.push({
        seq, role: 'tool', event_type: type, created_at: createdAt,
        content: lineText, tool_names: name, files_touched: extractFileMentions(lineText).join('\n'),
      });
    }
  }

  return finalizeSession('workbuddy', rawId, filePath, stat, { cwd, title, startedAt, updatedAt, turnCount, events }, cfg);
}

function discoverProjectJsonlTool(tool, rootDir, parser, sources, failedTools) {
  if (!rootDir || !fs.existsSync(rootDir)) {
    failedTools.add(tool);
    return;
  }
  try {
    for (const d of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const dirPath = path.join(rootDir, d.name);
      let entries = [];
      try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { failedTools.add(tool); continue; }
      for (const f of entries) {
        if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
        const p = path.join(dirPath, f.name);
        const st = safeLstat(p);
        if (st && st.isFile() && st.size > 0) {
          const rawId = path.basename(f.name, '.jsonl');
          sources.push({ tool, filePath: p, sourceKey: normalizePathKey(p), baseUid: `${tool}:${rawId}`, stat: st, parser });
        }
      }
    }
  } catch {
    failedTools.add(tool);
  }
}

function discoverSessionSources(cfg) {
  const sources = [];
  const failedTools = new Set();
  const enabled = new Set(cfg.enabledTools);

  // 1. Claude Code (~/.claude/projects/*/*.jsonl)
  if (enabled.has('claude-code')) {
    discoverProjectJsonlTool(
      'claude-code',
      cfg.toolPaths['claude-code']?.sessionsDir,
      (p, st, c) => parseAnthropicJsonlFile('claude-code', p, st, c),
      sources,
      failedTools
    );
  }

  // 2. Codex CLI (~/.codex/sessions/**/*.jsonl)
  if (enabled.has('codex')) {
    const codexRoot = cfg.toolPaths.codex?.sessionsDir;
    if (codexRoot && fs.existsSync(codexRoot)) {
      const walkCodex = (dir, depth = 0) => {
        if (depth > 4) return;
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { failedTools.add('codex'); return; }
        for (const e of entries) {
          const p = path.join(dir, e.name);
          if (e.isDirectory()) walkCodex(p, depth + 1);
          else if (e.isFile() && e.name.endsWith('.jsonl')) {
            const st = safeLstat(p);
            if (st && st.isFile() && st.size > 0) {
              const rawId = path.basename(e.name, '.jsonl');
              sources.push({ tool: 'codex', filePath: p, sourceKey: normalizePathKey(p), baseUid: `codex:${rawId}`, stat: st, parser: parseCodexFile });
            }
          }
        }
      };
      walkCodex(codexRoot);
    } else {
      failedTools.add('codex');
    }
  }

  // 3. Antigravity
  if (enabled.has('antigravity')) {
    const agRoot = cfg.toolPaths.antigravity?.sessionsDir;
    if (agRoot && fs.existsSync(agRoot)) {
      try {
        for (const d of fs.readdirSync(agRoot, { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          const p = path.join(agRoot, d.name, '.system_generated', 'logs', 'transcript.jsonl');
          const st = safeLstat(p);
          if (st && st.isFile() && st.size > 0) {
            sources.push({
              tool: 'antigravity', filePath: p, sourceKey: normalizePathKey(p),
              baseUid: `antigravity:${d.name}`, stat: st, parser: parseAntigravityFile,
            });
          }
        }
      } catch {
        failedTools.add('antigravity');
      }
    } else {
      failedTools.add('antigravity');
    }
  }

  // 4. Qoder (supports ~/.qoder-cn/projects and ~/.qoder/projects)
  if (enabled.has('qoder')) {
    const qDirs = (cfg.toolPaths.qoder?.sessionsDirs || []).filter((d) => d && fs.existsSync(d));
    if (!qDirs.length) {
      failedTools.add('qoder');
    } else {
      for (const dir of qDirs) {
        discoverProjectJsonlTool('qoder', dir, (p, st, c) => parseAnthropicJsonlFile('qoder', p, st, c), sources, failedTools);
      }
    }
  }

  // 5. DSH
  if (enabled.has('dsh')) {
    const dshRoot = cfg.toolPaths.dsh?.sessionsDir;
    if (dshRoot && fs.existsSync(dshRoot)) {
      const walkDsh = (dir, depth = 0) => {
        if (depth > 3) return;
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { failedTools.add('dsh'); return; }
        for (const e of entries) {
          const p = path.join(dir, e.name);
          if (e.isDirectory()) walkDsh(p, depth + 1);
          else if (e.isFile() && e.name.endsWith('.jsonl.zstd')) {
            const st = safeLstat(p);
            if (st && st.isFile() && st.size > 0) {
              const dirName = path.basename(path.dirname(p));
              sources.push({ tool: 'dsh', filePath: p, sourceKey: normalizePathKey(p), baseUid: `dsh:${dirName}`, stat: st, parser: parseDshFile });
            }
          }
        }
      };
      walkDsh(dshRoot);
    } else {
      failedTools.add('dsh');
    }
  }

  // 6. WorkBuddy
  if (enabled.has('workbuddy')) {
    discoverProjectJsonlTool('workbuddy', cfg.toolPaths.workbuddy?.sessionsDir, parseWorkBuddyFile, sources, failedTools);
  }

  // Disambiguate colliding baseUids across different project folders
  const uidCounts = new Map();
  for (const s of sources) uidCounts.set(s.baseUid, (uidCounts.get(s.baseUid) || 0) + 1);
  for (const s of sources) s.hasCollision = (uidCounts.get(s.baseUid) || 0) > 1;

  return { sources, failedTools };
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

  const pushNote = (entry) => {
    if (entry.stat.size > MAX_NOTE_FILE_BYTES) {
      warnings.push(`note_too_large:${entry.filePath}`);
      return;
    }
    const key = `${entry.source}:${normalizePathKey(entry.filePath)}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    notes.push(entry);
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
    // Only allow Markdown files; explicitly reject config/env files
    if (!/\.(md|markdown)$/i.test(base) || base === 'config.json' || base.startsWith('.env')) return;
    const st = safeLstat(p);
    if (st && st.isFile() && st.size > 0) pushNote({ source, filePath: p, stat: st });
  };

  // Built-in tool memory directories & files
  for (const tool of cfg.enabledTools || []) {
    const tp = cfg.toolPaths?.[tool];
    if (!tp) continue;
    const srcName = `${tool}-memory`;
    for (const d of tp.noteDirs || []) {
      if (fs.existsSync(d)) addDir(d, srcName);
    }
    for (const f of tp.noteFiles || []) {
      addFile(f, srcName);
    }
  }

  // User-configured extra note dirs & files
  for (const d of cfg.extraNoteDirs || []) addDir(d.path, d.source);
  for (const f of cfg.extraNoteFiles || []) addFile(f.path, f.source);

  // User-configured Obsidian / Markdown knowledge bases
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
              maxChars: kb.maxChars || 80000,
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
    for (const row of db.prepare(`SELECT session_uid, tool, source_path, source_key, file_mtime_ms, file_size FROM sessions`).all()) {
      const key = row.source_key || normalizePathKey(row.source_path);
      existingBySourceKey.set(key, row);
      existingUidToSourceKey.set(row.session_uid, key);
    }

    const upsertSession = db.prepare(`
      INSERT INTO sessions (
        session_uid, tool, raw_id, repo, cwd, title, preview,
        started_at, updated_at, turn_count, event_count,
        source_path, source_key, file_mtime_ms, file_size
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_uid) DO UPDATE SET
        repo=excluded.repo, cwd=excluded.cwd, title=excluded.title, preview=excluded.preview,
        started_at=excluded.started_at, updated_at=excluded.updated_at,
        turn_count=excluded.turn_count, event_count=excluded.event_count,
        source_path=excluded.source_path, source_key=excluded.source_key,
        file_mtime_ms=excluded.file_mtime_ms, file_size=excluded.file_size
    `);
    const deleteSession = db.prepare(`DELETE FROM sessions WHERE session_uid = ?`);
    const deleteEvents = db.prepare(`DELETE FROM events WHERE session_uid = ?`);
    const insertEvent = db.prepare(`
      INSERT INTO events (session_uid, seq, role, event_type, created_at, content, tool_names, files_touched)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const { sources, failedTools } = discoverSessionSources(cfg);
    const activeSourceKeys = new Set();
    const claimedUids = new Set();
    const liveUids = new Set();
    let updatedSessions = 0;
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

        if (prev && prev.session_uid !== s.session_uid) {
          deleteEvents.run(prev.session_uid);
          deleteSession.run(prev.session_uid);
        }

        if (!parsed.events.length) {
          if (prev) {
            deleteEvents.run(prev.session_uid);
            deleteSession.run(prev.session_uid);
            deletedSessions += 1;
          } else {
            skippedSessions += 1;
          }
          continue;
        }

        db.exec('BEGIN');
        upsertSession.run(
          s.session_uid, s.tool, s.raw_id, s.repo, s.cwd, s.title, s.preview,
          s.started_at, s.updated_at, s.turn_count, s.event_count,
          s.source_path, s.source_key, s.file_mtime_ms, s.file_size
        );
        deleteEvents.run(s.session_uid);
        for (const ev of parsed.events) {
          insertEvent.run(
            s.session_uid, ev.seq, ev.role, ev.event_type,
            ev.created_at, ev.content, ev.tool_names, ev.files_touched
          );
          insertedEvents += 1;
        }
        db.exec('COMMIT');
        liveUids.add(s.session_uid);
        updatedSessions += 1;
      } catch {
        try { db.exec('ROLLBACK'); } catch {}
        errors += 1;
      }
    }

    for (const [sKey, row] of existingBySourceKey.entries()) {
      if (failedTools.has(row.tool)) continue;
      // Never delete a session_uid that was just upserted/kept under a new moved path in this same pass
      if (liveUids.has(row.session_uid)) continue;
      if (!activeSourceKeys.has(sKey)) {
        db.exec('BEGIN');
        try {
          deleteEvents.run(row.session_uid);
          deleteSession.run(row.session_uid);
          db.exec('COMMIT');
          deletedSessions += 1;
        } catch {
          try { db.exec('ROLLBACK'); } catch {}
          errors += 1;
        }
      }
    }

    // L1 Notes & Knowledge Bases
    const existingNotes = new Map();
    for (const row of db.prepare(`SELECT note_uid, source, file_mtime_ms, file_size FROM notes`).all()) {
      existingNotes.set(row.note_uid, row);
    }
    const upsertNote = db.prepare(`
      INSERT INTO notes (note_uid, source, title, repo, file_path, updated_at, file_mtime_ms, file_size, content)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(note_uid) DO UPDATE SET
        title=excluded.title, repo=excluded.repo, updated_at=excluded.updated_at,
        file_mtime_ms=excluded.file_mtime_ms, file_size=excluded.file_size, content=excluded.content
    `);
    const deleteNote = db.prepare(`DELETE FROM notes WHERE note_uid = ?`);

    const { notes: noteSources, failedSources, warnings: noteWarnings } = discoverNoteSources(cfg);
    if (noteWarnings.length) warnings.push(...noteWarnings);
    const activeNoteUids = new Set();
    let updatedNotes = 0;
    for (const n of noteSources) {
      const uid = `${n.source}:${normalizePathKey(n.filePath)}`;
      activeNoteUids.add(uid);
      const mtime = Math.floor(n.stat.mtimeMs);
      const prev = existingNotes.get(uid);
      if (!full && prev && prev.file_mtime_ms === mtime && prev.file_size === n.stat.size) continue;
      try {
        const raw = fs.readFileSync(n.filePath, 'utf8');
        const cleaned = redactSecrets(raw).trim();
        if (!cleaned) continue;
        const bodyNoFm = cleaned.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
        const firstHeading = bodyNoFm.match(/^#\s+(.+)$/m)?.[1] || path.basename(n.filePath, path.extname(n.filePath));
        const repo = inferRepo(path.dirname(n.filePath), cleaned.slice(0, 600), cfg);
        upsertNote.run(
          uid, n.source, firstHeading.slice(0, 160), repo, n.filePath,
          toIsoTime(n.stat.mtimeMs), mtime, n.stat.size, clipText(cleaned, n.maxChars || 20000)
        );
        updatedNotes += 1;
      } catch {
        errors += 1;
      }
    }

    let deletedNotes = 0;
    for (const [uid, row] of existingNotes.entries()) {
      if (failedSources.has(row.source)) continue;
      if (!activeNoteUids.has(uid)) {
        deleteNote.run(uid);
        deletedNotes += 1;
      }
    }

    const nowMs = Date.now();
    db.prepare(`INSERT INTO meta(key, value) VALUES ('last_sync_ms', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(nowMs));
    db.prepare(`INSERT INTO meta(key, value) VALUES ('last_sync_iso', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(new Date(nowMs).toISOString());

    return {
      skipped: false,
      dbPath: targetDb,
      discoveredSessions: sources.length,
      updatedSessions,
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
