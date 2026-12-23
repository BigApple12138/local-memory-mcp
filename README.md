# local-memory-mcp

**Zero-dependency, local-first unified memory & Markdown/Obsidian knowledge-base MCP server across AI coding agents.**

[English](README.md) · [简体中文](README.zh-CN.md)

[![Node.js >= 22.15](https://img.shields.io/badge/node-%3E%3D22.15-339933.svg)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](#why-zero-dependencies)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Inspired by [*The Bitter Lesson for Agent Memory*](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory): instead of spending LLM tokens at ingest time to lossily compress conversations into black-box vector stores or entity graphs, **keep every raw session event lossless in a local SQLite + FTS5 log and let the agent search it directly at query time**.

---

## Architecture (L0 / L1 / L2)

```text
+-----------------------------------------------------------------------+
|  Your AI Coding Agents (Claude Code / Codex / Antigravity / Qoder /   |
|  DSH / WorkBuddy) — any MCP-compatible client                         |
+-----------------------------------+-----------------------------------+
                                    | stdio JSON-RPC 2.0 (7 read-only tools)
                                    v
+-----------------------------------------------------------------------+
|  local-memory-mcp  (Pure Node.js >= 22.15, zero npm dependencies)     |
|  - Auto incremental sync (20s TTL, cross-process lock, 0 write locks  |
|    on cache hit)                                                      |
|  - CJK + Latin full-text search (FTS5 trigram + <3-char auto fallback)|
|  - Secret redaction before indexing & before note_read                |
+-------------------+-----------------------------------+---------------+
                    |                                   |
                    v                                   v
   +--------------------------------+   +-------------------------------+
   | L1 · High-Scent Index          |   | L2 · Immutable Event Log      |
   | - Obsidian / Markdown Vaults   |   | - Claude Code (.jsonl)        |
   | - Tool memory/*.md notes       |   | - Codex CLI (.jsonl)          |
   | - Session titles & previews    |   | - Antigravity (transcript)    |
   | - Line-accurate note_read      |   | - Qoder (.jsonl)              |
   +--------------------------------+   | - DSH (multi-frame .zstd)     |
                                        | - WorkBuddy (.jsonl)          |
                                        +-------------------------------+
```

> **L0 (Hot Cache)** stays in your existing agent rules (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`). `local-memory-mcp` provides **L1 + L2** shared across every tool on your machine.

---

## Features

- **Zero External Dependencies**: Uses Node.js 22+ built-in `node:sqlite`, `FTS5 (trigram)`, and `zlib.zstdDecompressSync`. No Docker, no Python venv, no vector DB, no cloud API key, `$0` ingest cost.
- **6 Coding Agents Out of the Box**:
  | Agent | Default Log Location | Format |
  |---|---|---|
  | **Claude Code** | `~/.claude/projects/*/*.jsonl` | JSONL (+ `~/.claude/CLAUDE.md`) |
  | **OpenAI Codex CLI** | `~/.codex/sessions/**/*.jsonl` | JSONL (+ `~/.codex/AGENTS.md`) |
  | **Antigravity** | `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl` | JSONL |
  | **Qoder** | `~/.qoder-cn/projects/*/*.jsonl`, `~/.qoder/projects/*/*.jsonl` | JSONL (+ `memory/*.md`) |
  | **DSH** | `~/.dsh/sessions/*/*/session.v4.jsonl.zstd` | Multi-frame concatenated zstd |
  | **WorkBuddy** | `~/.workbuddy/projects/*/*.jsonl` | JSONL (+ `memory/*.md`, `MEMORY.md`) |
- **Obsidian / Markdown Knowledge Base Fusion**: Index one or more Markdown vaults with custom folder-to-tag rules (`kb-distilled`, `kb-repo-wiki`, etc.), repo alias mapping, automatic stale-file reclamation, and lossless line-range reading via `note_read`.
- **CJK + Latin Full-Text Search**: Uses SQLite `FTS5 trigram` for `>= 3` code-point terms (handles Chinese/Japanese/Korean substrings natively without external tokenizers) and seamlessly falls back to case-insensitive scans for 1–2 character terms (e.g. `AI`, `DB`, `风控`).
- **Hardened Read-Only Security**:
  - Dedicated read-only SQLite connection (`readOnly: true` + `PRAGMA query_only = ON`) + SQL AST-style validator blocking multi-statements, DDL/DML, `PRAGMA` setters, and `load_extension` while allowing safe functions like `replace(...)`.
  - Streaming row iteration (`stmt.iterate()`) with hard row & character caps so queries never OOM the server.
  - `note_read` enforces `lstat` symlink rejection, `realpath` root-allowlist checks, and a 4 MB file size cap.
  - Built-in secret redaction (private keys with ReDoS bounds, API keys, JWTs, Bearer/Basic headers, URL credentials, English & Chinese password/token assignments).

---

## Quick Start

### Requirements
- **Node.js >= 22.15.0** (provides native `node:sqlite` + `zlib.zstdDecompressSync`).

### 1. Clone & Verify
```bash
git clone https://github.com/BigApple12138/local-memory-mcp.git
cd local-memory-mcp
npm test
```

### 2. Create Your Local Config (Optional)
Works with zero configuration out of the box (auto-discovers installed agents and stores the DB at `~/.local-memory/memory.db`).

To customize the database path (e.g. put it on another drive) or attach Obsidian/Markdown vaults:
```bash
npm run init-config -- ./config.json
# Edit ./config.json (gitignored — never committed)
```

### 3. Run Initial Sync & Check Status
```bash
npm run sync:full
npm run status
```

---

## Configuration (`config.json`)

Config lookup order:
1. `LOCAL_MEMORY_CONFIG` environment variable
2. `./config.json` in the project directory (gitignored)
3. `~/.local-memory/config.json`
4. Built-in defaults

See [`config.example.json`](config.example.json) for all fields:

```json
{
  "dbPath": "~/.local-memory/memory.db",
  "syncTtlMs": 20000,
  "enabledTools": ["claude-code", "codex", "antigravity", "qoder", "dsh", "workbuddy"],
  "knownRepos": ["my-backend-service", "my-frontend-app"],
  "repoAliases": { "backend-wiki": "my-backend-service" },
  "workspaceRoots": ["~/workspace"],
  "knowledgeBases": [
    {
      "path": "~/Documents/ObsidianVault",
      "defaultSource": "kb-note",
      "maxChars": 80000,
      "skipDirs": [".git", ".obsidian", ".trash", "node_modules"],
      "skipFilenameContains": ["template"],
      "rules": [
        { "prefix": "02_Distilled/", "source": "kb-distilled" },
        { "prefix": "05_Projects/", "source": "kb-repo-wiki" }
      ]
    }
  ]
}
```

Environment overrides:
- `LOCAL_MEMORY_CONFIG` — explicit config file path
- `LOCAL_MEMORY_DB_PATH` — override SQLite database path
- `LOCAL_MEMORY_SYNC_TTL_MS` — auto-sync freshness window in ms (default `20000`)
- `LOCAL_MEMORY_DEBUG=1` — emit sync warnings to `stderr`

Per-agent custom directories can also be overridden under `toolPaths` (keys: `sessionsDir`, `sessionsDirs`, `noteDirs`, `noteFiles` — see [`config.example.json`](config.example.json)).

---

## Connecting Your MCP Clients

Replace `/path/to/local-memory-mcp` with your actual clone path (on Windows, use escaped backslashes like `D:\\path\\to\\local-memory-mcp\\bin\\cli.mjs`).

### Claude Code / Antigravity / Qoder / WorkBuddy (JSON `mcpServers`)

```json
{
  "mcpServers": {
    "local-memory": {
      "type": "stdio",
      "command": "node",
      "args": [
        "--no-warnings",
        "/path/to/local-memory-mcp/bin/cli.mjs"
      ]
    }
  }
}
```

*(For Antigravity `~/.gemini/config/mcp_config.json`, `"type": "stdio"` can be omitted.)*

### DSH (`cordis.patch.yml`)

```yaml
- insert:
    - id: mcp-local-memory
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: local-memory
        transport: stdio
        command: node
        args:
          - '--no-warnings'
          - '/path/to/local-memory-mcp/bin/cli.mjs'
```

### Tip: Make Agents Query Automatically (L0 Routing Rule)

Add a short instruction to your global agent prompt (`CLAUDE.md`, `GEMINI.md`, `AGENTS.md`, or `USER.md`):

> When a task involves domain concepts, project architecture/pitfalls, or resuming prior work from another coding agent, query `local-memory` first (`notes_search` + `note_read` for knowledge bases; `sessions_list` / `sessions_search` + `sessions_read` for past sessions). If notes conflict with live code, always trust live code.

---

## MCP Tools Reference (7 Read-Only Tools)

| Tool | Purpose |
|---|---|
| `memory_status` | Show sync status, DB & WAL size, and counts per agent and knowledge-base source |
| `sessions_list` | List recent sessions across all agents (filter by `tool`, `repo`, `since`, `until`, `keyword`) |
| `sessions_search` | Full-text search across raw session logs (`FTS5 trigram` + short-term fallback) |
| `sessions_read` | Read verbatim events by `session_uid` and `from_seq..to_seq` window |
| `notes_search` | Full-text search across configured Obsidian/Markdown vaults and tool memory notes |
| `note_read` | Read verbatim line ranges of an indexed Markdown file (sandboxed to configured roots) |
| `sessions_query` | Run bounded, streaming read-only SQL (`SELECT` / `WITH` / `EXPLAIN` / allowlisted `PRAGMA`) |

---

## CLI Commands

```bash
node --no-warnings bin/cli.mjs                  # Start stdio MCP server
node --no-warnings bin/cli.mjs sync             # Run incremental sync
node --no-warnings bin/cli.mjs sync --full      # Full rebuild + stale cleanup
node --no-warnings bin/cli.mjs status           # Print JSON database summary
node --no-warnings bin/cli.mjs init-config      # Create starter ~/.local-memory/config.json
node --no-warnings bin/cli.mjs --version        # Print version
node --no-warnings bin/cli.mjs --help           # Print CLI usage
npm test                                        # Run isolated 6-agent + security test suite
```

---

## License

[MIT](LICENSE)
