#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { PROJECT_ROOT, loadConfig, expandHome } from '../src/config.mjs';
import { syncAll } from '../src/ingest.mjs';
import { startMcpServer, getStatus } from '../src/mcp-server.mjs';
import { runDoctor } from '../src/doctor.mjs';

const args = process.argv.slice(2);
const first = args[0] || 'serve';

function printHelp() {
  console.log(`bitter-memory-mcp — Zero-dependency local SQLite+FTS5 cross-agent memory & Markdown KB MCP
(Installed bin alias: local-memory-mcp; always invoke via npx -y bitter-memory-mcp)

Usage:
  bitter-memory-mcp [serve]               Start stdio MCP server (default)
  bitter-memory-mcp sync [--full]         Run incremental (or full) ingestion
  bitter-memory-mcp status                Print indexed session/event/note statistics
  bitter-memory-mcp doctor                Inspect runtime, config, DB and data-source paths (exit 1 on failures)
  bitter-memory-mcp init-config [path]    Create a starter config.json (default: ~/.local-memory/config.json)
  bitter-memory-mcp --version               Print package version
  bitter-memory-mcp --help                  Show this help

Environment variables:
  LOCAL_MEMORY_CONFIG                      Explicit path to config.json
  LOCAL_MEMORY_DB_PATH                     Override SQLite database path
  LOCAL_MEMORY_SYNC_TTL_MS                 Auto-sync freshness window in ms (default: 20000)
  CODEX_HOME                               Codex home directory (sessions and AGENTS.md)
  LOCAL_MEMORY_STRICT_REPO                 Enable strict multi-repo isolation (1/true; default: false)
  LOCAL_MEMORY_DEFAULT_REPO                Pin strict mode to one repository
  LOCAL_MEMORY_ALLOW_QUERY_IN_STRICT_REPO  Re-enable sessions_query in strict mode (1/true)
  LOCAL_MEMORY_DEBUG                       Emit sync diagnostics to stderr when set to 1
`);
}

if (first === '--help' || first === '-h') {
  printHelp();
  process.exit(0);
}

if (first === '--version' || first === '-v') {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  console.log(pkg.version);
  process.exit(0);
}

const cmd = first;
if (cmd === 'serve') {
  startMcpServer();
} else if (cmd === 'sync') {
  const full = args.includes('--full');
  console.log(JSON.stringify(syncAll({ full }), null, 2));
} else if (cmd === 'status') {
  console.log(JSON.stringify(getStatus(loadConfig(), { forceSync: false }), null, 2));
} else if (cmd === 'doctor') {
  let report;
  try {
    report = runDoctor(loadConfig());
  } catch (err) {
    report = {
      ok: false,
      platform: process.platform,
      node: process.version,
      db_path: '',
      summary: { ok: 0, warn: 0, fail: 1 },
      checks: [{ id: 'config', status: 'fail', message: `Failed to load config: ${err.message}` }],
    };
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
} else if (cmd === 'init-config') {
  const rawTarget = args[1];
  if (rawTarget && rawTarget.startsWith('-')) {
    console.error(`Invalid target path: ${rawTarget}`);
    process.exit(1);
  }
  const target = rawTarget ? expandHome(rawTarget) : path.join(os.homedir(), '.local-memory', 'config.json');
  if (fs.existsSync(target)) {
    console.error(`Config already exists: ${target}`);
    process.exit(1);
  }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(PROJECT_ROOT, 'config.example.json'), target);
    console.log(`Created starter config at: ${target}`);
  } catch (err) {
    console.error(`Failed to write config at ${target}: ${err.message}`);
    process.exit(1);
  }
} else {
  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}
