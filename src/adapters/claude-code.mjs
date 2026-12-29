// Claude Code JSONL adapter.
import { discoverProjectJsonlTool } from './common.mjs';
import { parseAnthropicJsonlLines } from './anthropic-jsonl.mjs';

export function discoverClaudeCodeSources(cfg, sources, failedTools) {
  discoverProjectJsonlTool('claude-code', cfg.toolPaths['claude-code']?.sessionsDir, parseAnthropicJsonlLines, sources, failedTools);
}
