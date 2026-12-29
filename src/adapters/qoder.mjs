// Qoder (CN / international) JSONL adapter.
import fs from 'node:fs';
import { discoverProjectJsonlTool } from './common.mjs';
import { parseAnthropicJsonlLines } from './anthropic-jsonl.mjs';

export function discoverQoderSources(cfg, sources, failedTools) {
  const qDirs = (cfg.toolPaths.qoder?.sessionsDirs || []).filter((d) => d && fs.existsSync(d));
  if (!qDirs.length) {
    failedTools.add('qoder');
    return;
  }
  for (const dir of qDirs) {
    discoverProjectJsonlTool('qoder', dir, parseAnthropicJsonlLines, sources, failedTools);
  }
}
