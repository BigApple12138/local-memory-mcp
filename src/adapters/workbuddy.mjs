// WorkBuddy JSONL adapter.
import { redactSecrets, cleanInjectedNoise, clipText, extractFileMentions, toIsoTime, maxIso } from '../redact.mjs';
import { extractTextFromContentBlocks, discoverProjectJsonlTool } from './common.mjs';

export function parseWorkBuddyLines(lines, startSeq = 0) {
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

export function discoverWorkBuddySources(cfg, sources, failedTools) {
  discoverProjectJsonlTool('workbuddy', cfg.toolPaths.workbuddy?.sessionsDir, parseWorkBuddyLines, sources, failedTools);
}
