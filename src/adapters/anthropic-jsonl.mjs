// Shared Anthropic-style JSONL parser used by Claude Code and Qoder.
import { redactSecrets, cleanInjectedNoise, clipText, extractFileMentions, toIsoTime, maxIso } from '../redact.mjs';
import { extractTextFromContentBlocks } from './common.mjs';

export function parseAnthropicJsonlLines(lines, startSeq = 0) {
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
