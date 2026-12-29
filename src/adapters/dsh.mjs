// DSH multi-frame zstd-compressed JSONL adapter.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { redactSecrets, cleanInjectedNoise, clipText, extractFileMentions, toIsoTime, maxIso, normalizePathKey } from '../redact.mjs';
import { safeLstat, extractTextFromContentBlocks, finalizeSession } from './common.mjs';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
export const MAX_ZSTD_DECOMPRESSED_BYTES = 256 * 1024 * 1024; // 256 MB bomb guard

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

export function parseDshFile(filePath, stat, cfg) {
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

export function discoverDshSources(cfg, sources, failedTools) {
  const dshRoot = cfg.toolPaths.dsh?.sessionsDir;
  if (!dshRoot || !fs.existsSync(dshRoot)) {
    failedTools.add('dsh');
    return;
  }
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
}
