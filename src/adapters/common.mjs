// Shared adapter utilities: file stat helpers, dual 4 KB tail-append anchors, JSONL reading, and session finalization.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { inferRepo, toIsoTime, normalizePathKey } from '../redact.mjs';

export const HEAD_HASH_BYTES = 4096;

export function safeLstat(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

export function sqliteCombinedStat(dbFilePath) {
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

export function pathHash8(p) {
  return crypto.createHash('sha1').update(normalizePathKey(p)).digest('hex').slice(0, 8);
}

// Hash up to 4 KB prefix and encode "<len>:<sha1>" so small files (<4 KB) stay tail-appendable as they grow.
export function computeHeadHash(filePath, byteLen) {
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

export function matchesHeadHash(filePath, storedHeadHash) {
  if (!storedHeadHash || !storedHeadHash.includes(':')) return false;
  const idx = storedHeadHash.indexOf(':');
  const len = Number(storedHeadHash.slice(0, idx));
  if (!Number.isFinite(len) || len <= 0) return false;
  return computeHeadHash(filePath, len) === storedHeadHash;
}

// Hash up to 4 KB ending at byteOffset as a pre-cursor boundary anchor for append-only JSONL logs.
// Combined with computeHeadHash, this detects truncation, rotation, and rewrites within either 4 KB boundary in O(1);
// arbitrary equal-length interior edits between anchors are intentionally not hashed to keep appends O(delta) (use sync --full to rebuild).
export function computeTailHash(filePath, byteOffset) {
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
export function readJsonlRange(filePath, startOffset, fileSize) {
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

export function extractTextFromContentBlocks(content, includeToolUse = true) {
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

export function findLastAssistant(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].role === 'assistant') return events[i];
  }
  return null;
}

export function finalizeSession(tool, rawId, filePath, stat, parsed, cfg, { byteOffset = 0, headHash = '', tailHash = '', warnings = [] } = {}) {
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

export function parseJsonlSessionFull(tool, rawId, filePath, stat, lineParser, cfg) {
  const { lines, nextOffset } = readJsonlRange(filePath, 0, stat.size);
  const parsed = lineParser(lines, 0);
  const headHash = computeHeadHash(filePath, stat.size);
  const tailHash = computeTailHash(filePath, nextOffset);
  return finalizeSession(tool, rawId, filePath, stat, parsed, cfg, { byteOffset: nextOffset, headHash, tailHash });
}

export function discoverProjectJsonlTool(tool, rootDir, lineParser, sources, failedTools) {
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
