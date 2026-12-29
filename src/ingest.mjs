// Incremental 7-agent + configurable Markdown/Obsidian KB ingestor.
// Supports byte-offset tail-append for active JSONL logs (Claude Code, Codex, Antigravity, Qoder, WorkBuddy)
// and multi-frame zstd decoding for DSH.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { loadConfig, DEFAULT_NOTE_MAX_CHARS } from './config.mjs';
import { openWriteDb, openReadDb, ensureDbDir, SCHEMA_VERSION } from './schema.mjs';
import { buildShortTokens } from './short-index.mjs';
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
const HEAD_HASH_BYTES = 4096;
export const MAX_ZSTD_DECOMPRESSED_BYTES = 256 * 1024 * 1024; // 256 MB bomb guard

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

function sqliteCombinedStat(dbFilePath) {
  const main = safeLstat(dbFilePath);
  if (!main || !main.isFile() || main.size <= 0) return null;
  const wal = safeLstat(`${dbFilePath}-wal`);
  if (wal && wal.isFile()) {
    return {
      mtimeMs: Math.max(main.mtimeMs, wal.mtimeMs),
      size: main.size + wal.size,
    };
  }
  return { mtimeMs: main.mtimeMs, size: main.size };
}

function pathHash8(p) {
  return crypto.createHash('sha1').update(normalizePathKey(p)).digest('hex').slice(0, 8);
}

// Hash up to 4 KB prefix and encode "<len>:<sha1>" so small files (<4 KB) stay tail-appendable as they grow.
function computeHeadHash(filePath, byteLen) {
  const len = Math.min(HEAD_HASH_BYTES, byteLen);
  if (len <= 0) return '';
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, 0);
    if (bytesRead < len) return '';
    return `${bytesRead}:${crypto.createHash('sha1').update(buf.subarray(0, bytesRead)).digest('hex')}`;
  } finally {
    fs.closeSync(fd);
  }
}

function matchesHeadHash(filePath, storedHeadHash) {
  if (!storedHeadHash || !storedHeadHash.includes(':')) return false;
  const idx = storedHeadHash.indexOf(':');
  const len = Number(storedHeadHash.slice(0, idx));
  if (!Number.isFinite(len) || len <= 0) return false;
  return computeHeadHash(filePath, len) === storedHeadHash;
}

// Hash up to 4 KB ending at byteOffset as a pre-cursor boundary anchor for append-only JSONL logs.
// Combined with computeHeadHash, this detects truncation, rotation, and rewrites within either 4 KB boundary in O(1);
// arbitrary equal-length interior edits between anchors are intentionally not hashed to keep appends O(delta) (use sync --full to rebuild).
function computeTailHash(filePath, byteOffset) {
  const len = Math.min(HEAD_HASH_BYTES, byteOffset);
  if (len <= 0) return '';
  const start = byteOffset - len;
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, start);
    if (bytesRead < len) return '';
    return `${bytesRead}:${crypto.createHash('sha1').update(buf.subarray(0, bytesRead)).digest('hex')}`;
  } finally {
    fs.closeSync(fd);
  }
}

// Read complete UTF-8 JSONL lines starting at byteOffset without corrupting a half-written trailing line.
function readJsonlRange(filePath, startOffset, fileSize) {
  const toRead = fileSize - startOffset;
  if (toRead <= 0) return { lines: [], nextOffset: startOffset };
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = fs.readSync(fd, buf, 0, toRead, startOffset);
    const slice = buf.subarray(0, bytesRead);
    const lastNl = slice.lastIndexOf(0x0a);

    let consumed = bytesRead;
    if (lastNl === -1) {
      // No newline in the chunk: only consume if the single line is already complete valid JSON
      const candidate = slice.toString('utf8').trim();
      if (candidate) {
        try {
          JSON.parse(candidate);
        } catch {
          return { lines: [], nextOffset: startOffset };
        }
      }
    } else if (lastNl < bytesRead - 1) {
      // Trailing bytes after last newline: check whether it's complete JSON or an in-progress write
      const tailStr = slice.subarray(lastNl + 1).toString('utf8').trim();
      if (tailStr) {
        try {
          JSON.parse(tailStr);
        } catch {
          consumed = lastNl + 1;
        }
      }
    }

    const text = slice.subarray(0, consumed).toString('utf8');
    return {
      lines: text.split(/\r?\n/),
      nextOffset: startOffset + consumed,
    };
  } finally {
    fs.closeSync(fd);
  }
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
// Enforces a decompression bomb limit and handles trailing final-frame fallback.
export function decodeMultiFrameZstd(buf, maxDecompressedBytes = MAX_ZSTD_DECOMPRESSED_BYTES) {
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
  let totalBytes = 0;
  let okFrames = 0;
  let failedFrames = 0;
  let i = 0;
  while (i < starts.length - 1) {
    const budget = maxDecompressedBytes - totalBytes;
    if (budget <= 0) {
      throw new Error(`zstd decompressed output exceeds ${maxDecompressedBytes} bytes safety limit`);
    }
    let decoded = null;
    let nextIdx = i + 1;
    const maxProbe = Math.min(starts.length, i + 64);
    while (nextIdx < maxProbe) {
      try {
        decoded = zlib.zstdDecompressSync(buf.subarray(starts[i], starts[nextIdx]), { maxOutputLength: budget });
        break;
      } catch (err) {
        if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
          throw new Error(`zstd decompressed output exceeds ${maxDecompressedBytes} bytes safety limit`);
        }
        nextIdx++;
      }
    }
    // Final fallback: try decoding from starts[i] to end of buffer if bounded probe missed a large frame
    if (!decoded && maxProbe < starts.length) {
      try {
        decoded = zlib.zstdDecompressSync(buf.subarray(starts[i]), { maxOutputLength: budget });
        nextIdx = starts.length - 1;
      } catch (err) {
        if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
          throw new Error(`zstd decompressed output exceeds ${maxDecompressedBytes} bytes safety limit`);
        }
      }
    }
    if (decoded) {
      totalBytes += decoded.length;
      if (totalBytes > maxDecompressedBytes) {
        throw new Error(`zstd decompressed output exceeds ${maxDecompressedBytes} bytes safety limit`);
      }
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

function parseAntigravityLines(lines, startSeq = 0) {
  const events = [];
  let seq = startSeq, startedAt = '', updatedAt = '', title = '', cwd = '', turnCount = 0;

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
  return { cwd, title, startedAt, updatedAt, turnCount, events, lastSeq: seq };
}

function parseAnthropicJsonlLines(lines, startSeq = 0) {
  const events = [];
  let seq = startSeq, startedAt = '', updatedAt = '', title = '', cwd = '', turnCount = 0;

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
  return { cwd, title, startedAt, updatedAt, turnCount, events, lastSeq: seq };
}

function parseCodexLines(lines, startSeq = 0) {
  const events = [];
  let seq = startSeq, startedAt = '', updatedAt = '', title = '', cwd = '', turnCount = 0;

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
  return { cwd, title, startedAt, updatedAt, turnCount, events, lastSeq: seq };
}

function parseWorkBuddyLines(lines, startSeq = 0) {
  const events = [];
  let seq = startSeq, startedAt = '', updatedAt = '', title = '', cwd = '', turnCount = 0;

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
  return { cwd, title, startedAt, updatedAt, turnCount, events, lastSeq: seq };
}

function finalizeSession(tool, rawId, filePath, stat, parsed, cfg, { byteOffset = 0, headHash = '', tailHash = '', warnings = [] } = {}) {
  const { cwd, title, startedAt, updatedAt, turnCount, events, lastSeq } = parsed;
  const touchedAll = events.map((e) => e.files_touched).filter(Boolean).join(' ');
  const sampleText = events.slice(0, 30).map((e) => e.content).join(' ');
  const effectiveCwd = cwd || (touchedAll ? path.dirname(touchedAll.split(/\s+/)[0]) : '');
  const repo = inferRepo(effectiveCwd, `${touchedAll} ${sampleText}`, cfg);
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
      cwd: effectiveCwd,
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
      byte_offset: byteOffset,
      last_seq: lastSeq ?? events.length,
      head_hash: headHash,
      tail_hash: tailHash,
    },
    events,
    warnings,
  };
}

function parseJsonlSessionFull(tool, rawId, filePath, stat, lineParser, cfg) {
  const { lines, nextOffset } = readJsonlRange(filePath, 0, stat.size);
  const parsed = lineParser(lines, 0);
  const headHash = computeHeadHash(filePath, stat.size);
  const tailHash = computeTailHash(filePath, nextOffset);
  return finalizeSession(tool, rawId, filePath, stat, parsed, cfg, { byteOffset: nextOffset, headHash, tailHash });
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
    { cwd, title, startedAt, updatedAt, turnCount, events, lastSeq: seq },
    cfg,
    { byteOffset: stat.size, headHash: '', warnings: failedFrames > 0 ? [`zstd_failed_frames=${failedFrames}`] : [] }
  );
}

function decodeFileUriToPath(uri) {
  if (!uri || typeof uri !== 'string') return '';
  const trimmed = uri.trim();
  if (!trimmed.toLowerCase().startsWith('file://')) return trimmed;
  try {
    const u = new URL(trimmed);
    let p = decodeURIComponent(u.pathname || '');
    if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
    return p;
  } catch {
    return trimmed.replace(/^file:\/\/\/?/i, '');
  }
}

function resolveCursorGlobalDbPath(workspaceDbPath, cfg) {
  const configured = cfg.toolPaths?.cursor?.globalStorageDb;
  if (configured) return configured;
  const wsStorageDir = path.dirname(path.dirname(workspaceDbPath));
  return path.resolve(wsStorageDir, '..', 'globalStorage', 'state.vscdb');
}

function resolveCursorKvTable(db) {
  const tables = db.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('cursorDiskKV', 'ItemTable')`
  ).all().map((r) => r.name);
  if (tables.includes('cursorDiskKV')) return 'cursorDiskKV';
  if (tables.includes('ItemTable')) return 'ItemTable';
  return '';
}

function parseCursorWorkspaceDb(filePath, stat, cfg) {
  const rawId = path.basename(path.dirname(filePath));
  let cwd = '';
  const wsJsonPath = path.join(path.dirname(filePath), 'workspace.json');
  try {
    if (fs.existsSync(wsJsonPath)) {
      const wsObj = JSON.parse(fs.readFileSync(wsJsonPath, 'utf8'));
      const rawFolder = wsObj?.folder || wsObj?.workspace || '';
      cwd = decodeFileUriToPath(String(rawFolder));
    }
  } catch {}

  const events = [];
  const warnings = [];
  let title = '';
  let startedAt = '';
  let updatedAt = '';
  let seq = 0;
  let turnCount = 0;
  const fallbackIso = toIsoTime(stat.mtimeMs);

  const pushBubbleEvent = (rawText, role, ts, eventType) => {
    const cleaned = redactSecrets(cleanInjectedNoise(String(rawText || ''))).trim();
    if (!cleaned) return;
    const eventTs = ts || fallbackIso;
    if (!startedAt || (eventTs && eventTs < startedAt)) startedAt = eventTs;
    updatedAt = maxIso(updatedAt, eventTs);
    seq += 1;
    if (role === 'user') turnCount += 1;
    if (!title && role === 'user') title = cleaned.replace(/\s+/g, ' ').slice(0, 120);
    events.push({
      seq,
      role,
      event_type: eventType,
      created_at: eventTs,
      content: clipText(cleaned, 12000),
      tool_names: '',
      files_touched: extractFileMentions(cleaned).join('\n'),
    });
  };

  // Throw on SQLite open/read failure (e.g. SQLITE_BUSY while Cursor is running) so syncAll
  // records errors++ and preserves previously indexed history instead of deleting it.
  let vscdb = null;
  let rows = [];
  try {
    vscdb = new DatabaseSync(filePath, { readOnly: true, timeout: 3000 });
    rows = vscdb.prepare(
      `SELECT key, value FROM ItemTable WHERE key IN ('aiService.prompts', 'composer.composerData')`
    ).all();
  } finally {
    try { vscdb?.close(); } catch {}
  }

  const composersMeta = [];
  for (const row of rows) {
    if (!row?.value) continue;
    let data;
    try { data = JSON.parse(String(row.value)); } catch { continue; }

    if (row.key === 'aiService.prompts' && Array.isArray(data)) {
      for (const item of data) {
        const rawText = typeof item === 'string' ? item : (item?.text || '');
        const ts = toIsoTime(item?.timestamp || item?.createdAt) || fallbackIso;
        pushBubbleEvent(rawText, 'user', ts, 'aiService.prompts');
      }
    } else if (row.key === 'composer.composerData' && data && typeof data === 'object') {
      const list = Array.isArray(data.allComposers) ? data.allComposers : [];
      for (const comp of list) {
        if (comp && typeof comp === 'object') composersMeta.push(comp);
      }
    }
  }

  if (composersMeta.length > 0) {
    const globalDbPath = resolveCursorGlobalDbPath(filePath, cfg);
    const globalStat = safeLstat(globalDbPath);
    let globalDb = null;
    let getKvStmt = null;
    let rangeKvStmt = null;

    if (globalStat && globalStat.isFile() && globalStat.size > 0) {
      try {
        globalDb = new DatabaseSync(globalDbPath, { readOnly: true, timeout: 3000 });
        const kvTable = resolveCursorKvTable(globalDb);
        if (kvTable) {
          getKvStmt = globalDb.prepare(`SELECT value FROM "${kvTable}" WHERE key = ?`);
          rangeKvStmt = globalDb.prepare(
            `SELECT value FROM "${kvTable}" WHERE key >= ? AND key < ? ORDER BY key ASC LIMIT 500`
          );
        }
      } catch (err) {
        try { globalDb?.close(); } catch {}
        throw err;
      }
    }

    try {
      for (const comp of composersMeta) {
        const compName = redactSecrets(String(comp.name || '')).trim();
        if (compName && !title) title = compName.replace(/\s+/g, ' ').slice(0, 120);
        const compTs = toIsoTime(comp.lastUpdatedAt || comp.createdAt) || fallbackIso;
        const composerId = String(comp.composerId || comp.id || '').trim();

        let loadedFromGlobal = false;
        if (composerId && getKvStmt) {
          const cdRow = getKvStmt.get(`composerData:${composerId}`);
          if (cdRow?.value) {
            let cdObj = null;
            try { cdObj = JSON.parse(String(cdRow.value)); } catch {}
            if (cdObj && typeof cdObj === 'object') {
              const cdName = redactSecrets(String(cdObj.name || '')).trim();
              if (cdName && !title) title = cdName.replace(/\s+/g, ' ').slice(0, 120);
              const cdTs = toIsoTime(cdObj.lastUpdatedAt || cdObj.createdAt) || compTs;

              const headers = Array.isArray(cdObj.fullConversationHeadersOnly) ? cdObj.fullConversationHeadersOnly : [];
              if (headers.length > 0) {
                loadedFromGlobal = true;
                for (const h of headers) {
                  const bid = String(h?.bubbleId || '').trim();
                  if (!bid) continue;
                  const bRow = getKvStmt.get(`bubbleId:${composerId}:${bid}`);
                  if (!bRow?.value) continue;
                  let bObj = null;
                  try { bObj = JSON.parse(String(bRow.value)); } catch { continue; }
                  if (!bObj || typeof bObj !== 'object') continue;
                  const bType = bObj.type !== undefined ? bObj.type : h.type;
                  const role = bType === 1 ? 'user' : 'assistant';
                  const ts = toIsoTime(bObj.createdAt || bObj.timestamp) || cdTs;
                  pushBubbleEvent(bObj.text || '', role, ts, 'composer.bubble');
                }
              } else if (Array.isArray(cdObj.conversation) && cdObj.conversation.length > 0) {
                loadedFromGlobal = true;
                for (const bubble of cdObj.conversation) {
                  if (!bubble || typeof bubble !== 'object') continue;
                  const role = bubble.type === 1 ? 'user' : 'assistant';
                  const ts = toIsoTime(bubble.createdAt || bubble.timestamp) || cdTs;
                  pushBubbleEvent(bubble.text || '', role, ts, 'composer.conversation');
                }
              }
            }
          }

          // Fallback: indexed key-prefix scan for bubbleId:<composerId>:* if composerData header was absent
          if (!loadedFromGlobal && rangeKvStmt) {
            const prefix = `bubbleId:${composerId}:`;
            const upper = `bubbleId:${composerId};`;
            const bRows = rangeKvStmt.all(prefix, upper);
            if (bRows.length > 0) {
              loadedFromGlobal = true;
              for (const bRow of bRows) {
                if (!bRow?.value) continue;
                let bObj = null;
                try { bObj = JSON.parse(String(bRow.value)); } catch { continue; }
                if (!bObj || typeof bObj !== 'object') continue;
                const role = bObj.type === 1 ? 'user' : 'assistant';
                const ts = toIsoTime(bObj.createdAt || bObj.timestamp) || compTs;
                pushBubbleEvent(bObj.text || '', role, ts, 'composer.bubble');
              }
            }
          }
        }

        // Legacy fallback: inline conversation array inside workspace composer.composerData
        if (!loadedFromGlobal && Array.isArray(comp.conversation)) {
          for (const bubble of comp.conversation) {
            if (!bubble || typeof bubble !== 'object') continue;
            const role = bubble.type === 1 ? 'user' : 'assistant';
            const ts = toIsoTime(bubble.createdAt || bubble.timestamp) || compTs;
            pushBubbleEvent(bubble.text || '', role, ts, 'composer.conversation');
          }
        }
      }
    } finally {
      try { globalDb?.close(); } catch {}
    }
  }

  return finalizeSession(
    'cursor', rawId, filePath, stat,
    { cwd, title, startedAt: startedAt || fallbackIso, updatedAt: updatedAt || fallbackIso, turnCount, events, lastSeq: seq },
    cfg,
    { byteOffset: stat.size, headHash: '', warnings }
  );
}

function discoverProjectJsonlTool(tool, rootDir, lineParser, sources, failedTools) {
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
          sources.push({
            tool, rawId, filePath: p, sourceKey: normalizePathKey(p),
            baseUid: `${tool}:${rawId}`, stat: st, supportsTail: true, lineParser,
            parser: (fp, s, c) => parseJsonlSessionFull(tool, rawId, fp, s, lineParser, c),
          });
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

  if (enabled.has('claude-code')) {
    discoverProjectJsonlTool('claude-code', cfg.toolPaths['claude-code']?.sessionsDir, parseAnthropicJsonlLines, sources, failedTools);
  }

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
              sources.push({
                tool: 'codex', rawId, filePath: p, sourceKey: normalizePathKey(p),
                baseUid: `codex:${rawId}`, stat: st, supportsTail: true, lineParser: parseCodexLines,
                parser: (fp, s, c) => parseJsonlSessionFull('codex', rawId, fp, s, parseCodexLines, c),
              });
            }
          }
        }
      };
      walkCodex(codexRoot);
    } else {
      failedTools.add('codex');
    }
  }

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
              tool: 'antigravity', rawId: d.name, filePath: p, sourceKey: normalizePathKey(p),
              baseUid: `antigravity:${d.name}`, stat: st, supportsTail: true, lineParser: parseAntigravityLines,
              parser: (fp, s, c) => parseJsonlSessionFull('antigravity', d.name, fp, s, parseAntigravityLines, c),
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

  if (enabled.has('qoder')) {
    const qDirs = (cfg.toolPaths.qoder?.sessionsDirs || []).filter((d) => d && fs.existsSync(d));
    if (!qDirs.length) {
      failedTools.add('qoder');
    } else {
      for (const dir of qDirs) {
        discoverProjectJsonlTool('qoder', dir, parseAnthropicJsonlLines, sources, failedTools);
      }
    }
  }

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
              sources.push({
                tool: 'dsh', rawId: dirName, filePath: p, sourceKey: normalizePathKey(p),
                baseUid: `dsh:${dirName}`, stat: st, supportsTail: false, parser: parseDshFile,
              });
            }
          }
        }
      };
      walkDsh(dshRoot);
    } else {
      failedTools.add('dsh');
    }
  }

  if (enabled.has('workbuddy')) {
    discoverProjectJsonlTool('workbuddy', cfg.toolPaths.workbuddy?.sessionsDir, parseWorkBuddyLines, sources, failedTools);
  }

  if (enabled.has('cursor')) {
    const cursorRoot = cfg.toolPaths.cursor?.sessionsDir;
    if (cursorRoot && fs.existsSync(cursorRoot)) {
      const globalDbPath = cfg.toolPaths.cursor?.globalStorageDb
        || path.resolve(cursorRoot, '..', 'globalStorage', 'state.vscdb');
      const globalCombined = sqliteCombinedStat(globalDbPath);
      const globalMtimeMs = globalCombined?.mtimeMs || 0;
      const globalSize = globalCombined?.size || 0;
      try {
        for (const d of fs.readdirSync(cursorRoot, { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          const dbFile = path.join(cursorRoot, d.name, 'state.vscdb');
          const wsCombined = sqliteCombinedStat(dbFile);
          if (wsCombined) {
            const effStat = {
              mtimeMs: Math.max(wsCombined.mtimeMs, globalMtimeMs),
              size: wsCombined.size + globalSize,
            };
            sources.push({
              tool: 'cursor',
              rawId: d.name,
              filePath: dbFile,
              sourceKey: normalizePathKey(dbFile),
              baseUid: `cursor:${d.name}`,
              stat: effStat,
              supportsTail: false,
              parser: parseCursorWorkspaceDb,
            });
          }
        }
      } catch {
        failedTools.add('cursor');
      }
    } else {
      failedTools.add('cursor');
    }
  }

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
