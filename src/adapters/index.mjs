// Registry of all built-in coding-agent session adapters.
import { discoverClaudeCodeSources } from './claude-code.mjs';
import { discoverCodexSources } from './codex.mjs';
import { discoverAntigravitySources } from './antigravity.mjs';
import { discoverQoderSources } from './qoder.mjs';
import { discoverDshSources } from './dsh.mjs';
import { discoverWorkBuddySources } from './workbuddy.mjs';
import { discoverCursorSources } from './cursor.mjs';

const ADAPTERS = {
  'claude-code': discoverClaudeCodeSources,
  codex: discoverCodexSources,
  antigravity: discoverAntigravitySources,
  qoder: discoverQoderSources,
  dsh: discoverDshSources,
  workbuddy: discoverWorkBuddySources,
  cursor: discoverCursorSources,
};

export function discoverSessionSources(cfg) {
  const sources = [];
  const failedTools = new Set();
  const enabled = new Set(cfg.enabledTools);

  for (const [tool, discover] of Object.entries(ADAPTERS)) {
    if (enabled.has(tool)) {
      discover(cfg, sources, failedTools);
    }
  }

  const uidCounts = new Map();
  for (const s of sources) uidCounts.set(s.baseUid, (uidCounts.get(s.baseUid) || 0) + 1);
  for (const s of sources) s.hasCollision = (uidCounts.get(s.baseUid) || 0) > 1;

  return { sources, failedTools };
}
