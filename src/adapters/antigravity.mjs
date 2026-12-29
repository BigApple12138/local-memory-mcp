// Google Antigravity transcript JSONL adapter.
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets, cleanInjectedNoise, clipText, extractFileMentions, toIsoTime, maxIso, normalizePathKey } from '../redact.mjs';
import { safeLstat, extractTextFromContentBlocks, parseJsonlSessionFull } from './common.mjs';

export function parseAntigravityLines(lines, startSeq = 0) {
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

export function discoverAntigravitySources(cfg, sources, failedTools) {
  const agRoot = cfg.toolPaths.antigravity?.sessionsDir;
  if (!agRoot || !fs.existsSync(agRoot)) {
    failedTools.add('antigravity');
    return;
  }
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
}
