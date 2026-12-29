// OpenAI Codex (CLI & Desktop App) JSONL adapter.
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets, cleanInjectedNoise, clipText, extractFileMentions, toIsoTime, maxIso, normalizePathKey } from '../redact.mjs';
import { safeLstat, extractTextFromContentBlocks, parseJsonlSessionFull } from './common.mjs';

export function parseCodexLines(lines, startSeq = 0) {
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

export function discoverCodexSources(cfg, sources, failedTools) {
  const codexRoot = cfg.toolPaths.codex?.sessionsDir;
  if (!codexRoot || !fs.existsSync(codexRoot)) {
    failedTools.add('codex');
    return;
  }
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
}
