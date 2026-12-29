<div align="center">

<img src="docs/banner.svg" alt="local-memory-mcp banner" width="100%" />

<h3>Never lose context when switching between AI coding agents.</h3>

<p>
  <strong>Zero-dependency, local-first SQLite + FTS5 (trigram) unified memory &amp; optional Markdown/Obsidian knowledge-base MCP server.</strong><br/>
  Unifies <strong>Claude Code</strong>, <strong>Codex (CLI &amp; Desktop App)</strong>, <strong>Antigravity</strong>, <strong>Qoder</strong>, <strong>DSH</strong>, <strong>WorkBuddy</strong>, and <strong>Cursor</strong> — with <code>$0</code> ingest cost and <code>0</code> idle context bloat.
</p>

<p>
  <a href="https://github.com/BigApple12138/local-memory-mcp/actions/workflows/ci.yml"><img src="https://github.com/BigApple12138/local-memory-mcp/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://www.npmjs.com/package/bitter-memory-mcp"><img src="https://img.shields.io/npm/v/bitter-memory-mcp?style=flat-square&color=cb3837&label=npm" alt="npm version" /></a>
  <a href="https://glama.ai/mcp/servers/BigApple12138/local-memory-mcp"><img src="https://glama.ai/mcp/servers/BigApple12138/local-memory-mcp/badges/score.svg" alt="Glama MCP server" /></a>
  <a href="https://m8ven.ai/mcp/bigapple12138/local-memory-mcp?s=readme"><img src="https://m8ven.ai/badge/mcp/bigapple12138/local-memory-mcp" alt="M8ven Trust Index" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.15-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.15" /></a>
  <img src="https://img.shields.io/badge/Dependencies-0-10b981?style=flat-square" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/Agents-7%20Built--in%20%2B%20Markdown%20KB-6366f1?style=flat-square" alt="7 Agents + Markdown KB" />
  <img src="https://img.shields.io/badge/Search-CJK%20%2B%20Latin%20FTS5-0ea5e9?style=flat-square" alt="CJK + Latin FTS5" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square" alt="MIT License" /></a>
</p>

<p>
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="#why-local-memory-mcp">Why</a> ·
  <a href="#see-it-in-action">In Action</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#connect-your-clients">Clients</a> ·
  <a href="#mcp-tools">Tools</a> ·
  <a href="#security-by-default">Security</a>
</p>

</div>

---

## Why `local-memory-mcp`?

If you use more than one AI coding tool (e.g., **Claude Code** for deep refactors, **Codex** for background tasks, **Cursor / Antigravity / Qoder / DSH / WorkBuddy** for daily workflows), your engineering decisions are trapped in isolated silos.

Inspired by [*The Bitter Lesson for Agent Memory*](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory), `local-memory-mcp` takes a deliberately simple, model-native approach:

> **Stop paying LLM tokens at ingest time to lossily compress conversations into black-box vector stores or entity graphs. Keep every raw session event lossless in a local SQLite + FTS5 database, and let the agent query it directly at test time.**

| Dimension | Cloud / Vector Memory (Mem0, etc.) | Prompt Stuffing / Startup Hooks | **`local-memory-mcp`** |
| :--- | :--- | :--- | :--- |
| **Ingest Cost** | LLM extraction on every turn | `$0` | **`$0` (pure local SQLite + FTS5)** |
| **Idle Context Tax** | Top-K injected on every prompt | Huge fixed prompt bloat | **`0` DB tokens idle (agentic pull on demand)** |
| **Information Fidelity** | Lossy upfront fact compression | Truncated / forgotten | **100% lossless verbatim event log + line-accurate notes** |
| **Privacy** | Uploads transcripts to 3rd-party cloud | Local | **100% local + built-in secret redaction** |
| **Multi-Tool Continuity** | Requires per-tool hooks & sync | Per-tool only | **Reads 7 agents' native logs directly** |
| **Future-Proofing** | Hand-crafted heuristics age poorly | Fixed window | **Gets smarter automatically as models improve at SQL/search** |

---

## See It in Action

Suppose yesterday you debugged a subtle token-bucket edge case in **Claude Code** and documented the rate-limit policy in your local **Markdown notes** (or Obsidian vault). Today you open **Antigravity** (or **Codex** / **Qoder**) and ask:

```text
You: "Before I touch the gateway middleware, why did we cap burst size yesterday,
      and what does our idempotency doc say?"
```

Behind the scenes, the agent pulls **only what it needs** in 2 millisecond-fast hops:

```text
1. sessions_search({ query: "burst size", repo: "payments-api" })
   -> Hits claude-code:sess-9f2a (seq 42) with exact snippet & timestamp
2. sessions_read({ session_uid: "claude-code:sess-9f2a", from_seq: 40, to_seq: 45 })
   -> Reads the exact verbatim decision & error trace from yesterday
3. notes_search({ query: "idempotency", source: "kb-distilled" }) -> note_read(...)
   -> Pulls lines 1..45 verbatim from your local Markdown notes
```

No copy-pasting transcripts. No cloud API bill. No noisy startup prompt injection.

---

## Architecture

`local-memory-mcp` implements a computer-inspired **L0 / L1 / L2 memory hierarchy** over an immutable event log:

```mermaid
flowchart LR
  subgraph Sources["Local Sources (Read-Only Scan)"]
    A1["Claude Code<br/>~/.claude/projects/*.jsonl"]
    A2["Codex CLI<br/>~/.codex/sessions/**/*.jsonl"]
    A3["Antigravity<br/>~/.gemini/antigravity/brain/*"]
    A4["Qoder<br/>~/.qoder-cn/projects/*.jsonl"]
    A5["DSH<br/>~/.dsh/sessions/**/*.jsonl.zstd"]
    A6["WorkBuddy<br/>~/.workbuddy/projects/*.jsonl"]
    A7["Cursor (VS Code storage)<br/>workspaceStorage + globalStorage/state.vscdb"]
    KB["Optional Markdown Folders<br/>(docs/, Obsidian, Logseq...) + Tool memory/*.md"]
  end

  subgraph Core["local-memory-mcp (Pure Node 22+, 0 npm deps)"]
    ING["Incremental Ingestor<br/>mtime+size · multi-frame zstd<br/>O(n) secret redaction · lockfile"]
    DB[("SQLite WAL + FTS5 (trigram)<br/>L1 Notes &amp; Session Index<br/>L2 Immutable Event Log")]
    MCP["Read-Only stdio MCP Server<br/>7 Tools · Streaming SQL Sandbox<br/>Symlink-Safe note_read"]
  end

  subgraph Clients["Any MCP Client (+ L0 Global Rules)"]
    C["Claude Code · Codex · Antigravity<br/>Qoder · DSH · WorkBuddy · Cursor"]
  end

  A1 & A2 & A3 & A4 & A5 & A6 & A7 & KB --> ING
  ING --> DB
  DB --> MCP
  MCP <-->|"On-demand pull<br/>(20s TTL auto-sync)"| C
```

- **L0 · Hot Cache (0-hop)** — Your existing `CLAUDE.md`, `AGENTS.md`, or `GEMINI.md` global rules.
- **L1 · High-Scent Index (1-hop)** — Optional local Markdown folders / Obsidian vaults (with custom folder-to-tag partitions), tool `memory/*.md`, and session metadata/previews.
- **L2 · Immutable Event Log (verbatim source of truth)** — Full-fidelity SQLite WAL + `FTS5 trigram` index across all 7 coding agents.

---

## Key Capabilities

- **Zero External Dependencies**: Runs purely on **Node.js >= 22.15** built-in `node:sqlite`, `FTS5 (trigram)`, and `zlib.zstdDecompressSync`. No `npm install`, no Docker, no Python venv, no vector DB.
- **7 Coding Agents Built In**:
  | Agent | Default Log Path | Format & Extras |
  | :--- | :--- | :--- |
  | **Claude Code** | `~/.claude/projects/*/*.jsonl` | JSONL + `~/.claude/CLAUDE.md` |
  | **OpenAI Codex (CLI & Desktop App)** | `~/.codex/sessions/**/*.jsonl` (`$CODEX_HOME`) | JSONL (`response_item` / `event_msg`) + `AGENTS.md` |
  | **Antigravity** | `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl` | JSONL (`USER_INPUT` / `PLANNER_RESPONSE`) |
  | **Qoder** | `~/.qoder-cn/projects/*/*.jsonl`, `~/.qoder/projects/*/*.jsonl` | JSONL + `~/.qoder-cn/memory/*.md` |
  | **DSH** | `~/.dsh/sessions/*/*/session.v4.jsonl.zstd` | Concatenated multi-frame zstd frame-by-frame decoder |
  | **WorkBuddy** | `~/.workbuddy/projects/*/*.jsonl` | JSONL + `~/.workbuddy/memory/*.md` & `MEMORY.md` |
  | **Cursor** *(VS Code storage)* | `%APPDATA%\Cursor\User\workspaceStorage\*\state.vscdb` (Win) / `~/Library/Application Support/Cursor/User/workspaceStorage/*/state.vscdb` (macOS) / `~/.config/Cursor/User/workspaceStorage/*/state.vscdb` (Linux) + sibling `globalStorage/state.vscdb` | Read-only `node:sqlite` (`cursorDiskKV` `composerData:` / `bubbleId:` + legacy `aiService.prompts`) + `workspace.json` repo inference. *Note: targets VS Code-based Cursor storage (pre-Grok Build rebrand); if Cursor is not installed, `doctor` reports a non-fatal missing-path warn (remove `"cursor"` from `enabledTools` in `config.json` to silence).* |
- **First-Class CJK + Latin Search**: `>= 3` Unicode code-point terms use `FTS5 trigram` (native Chinese/Japanese/Korean substring matching with zero tokenizer plugins); `1–2` char terms (like `AI`, `DB`, `风控`) are served from a compact `FTS5` unigram+bigram index (millisecond lookups even past 130k events, no scan cap); short terms containing punctuation or symbols fall back to a bounded case-insensitive scan; special characters (`foo-bar`, `/api/v1`) are safely quoted.
- **Optional Local Markdown / Obsidian KB Fusion**: Works with zero external knowledge base out of the box (pure cross-agent session memory + each agent's built-in memory files — **no Obsidian required**). Optionally attach **any** local Markdown folder (project `docs/`, plain notes, Typora, Logseq, Notion exports, or Obsidian vaults) with optional folder-prefix rules, repo alias mapping, automatic stale-file reclamation, and line-range reading via `note_read`.
- **Near-Real-Time Cross-Tool Sync**: Read queries perform a lock-free freshness check first (`0` write locks on cache hit); when stale (`> 20s`), an atomic cross-process lockfile coordinates a millisecond incremental sync. Growing append-only JSONL transcripts use O(delta) byte-offset tail-append guarded by dual 4 KB head/pre-cursor anchors (automatically falling back on truncation, rotation, or boundary rewrites; run `sync --full` to force a full rebuild).

---

## Quick Start

### Prerequisites
- **Node.js >= 22.15.0** (for native `node:sqlite` and `zlib.zstdDecompressSync`).

### 1. Run via `npx` (Zero Clone) or Clone from Source

**Option A — Zero-clone via npm** *(published as [`bitter-memory-mcp`](https://www.npmjs.com/package/bitter-memory-mcp), honoring *The Bitter Lesson for Agent Memory*)*:
```bash
npx -y bitter-memory-mcp sync --full
npx -y bitter-memory-mcp status
```

**Option B — Clone from source & run the isolated test suite**:
```bash
git clone https://github.com/BigApple12138/local-memory-mcp.git
cd local-memory-mcp
npm test
```
> [!NOTE]
> `npm test` runs in a temporary directory with synthetic fixtures for all 7 agents + a mock Markdown/Obsidian KB + security tests. It never touches your real data and cleans up automatically.

### 2. Optional: Configure Custom DB Path or Markdown Folders
Works out of the box with **zero configuration** and **no Obsidian required** (auto-discovers installed coding agents and their built-in memory files; stores DB at `~/.local-memory/memory.db`).

To place `memory.db` on another drive or attach local Markdown folders (project `docs/`, plain notes, Logseq, Obsidian vaults, etc.):
```bash
# Recommended for npx users (discovered automatically from any directory):
npx -y bitter-memory-mcp init-config
# Edit ~/.local-memory/config.json

# Or when cloned from source (stored in the repo root, gitignored):
npm run init-config -- ./config.json
```
> [!TIP]
> When running via `npx`, the package root points to npm's cache — a `./config.json` in your current working directory is **not** read automatically (to avoid untrusted per-repo configs). Use `~/.local-memory/config.json` or set `LOCAL_MEMORY_CONFIG=/path/to/config.json`.

### 3. Build Initial Index & Inspect Status (if cloned from source)
```bash
npm run sync:full
npm run status
```

---

## Connect Your Clients

The snippets below use **`npx -y bitter-memory-mcp`** (zero clone, auto-fetches from npm; on Windows, use `"command": "npx.cmd"` if your client cannot resolve `npx`). If you prefer running from a local git clone, replace `"command"` / `"args"` with `"node"` and `["--no-warnings", "/path/to/local-memory-mcp/bin/cli.mjs"]` (escape backslashes on Windows).

> [!IMPORTANT]
> Always invoke **`npx -y bitter-memory-mcp`**, not `npx local-memory-mcp` — unscoped `local-memory-mcp` on npm belongs to a different, unrelated package. The `local-memory-mcp` binary alias inside `package.json` only applies after `bitter-memory-mcp` is already installed locally/globally.

<details open>
<summary><strong>Claude Code / Qoder / WorkBuddy (JSON <code>mcpServers</code>)</strong></summary>

```json
{
  "mcpServers": {
    "local-memory": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "bitter-memory-mcp"
      ]
    }
  }
}
```

</details>

<details>
<summary><strong>Antigravity (<code>~/.gemini/config/mcp_config.json</code>)</strong></summary>

```json
{
  "mcpServers": {
    "local-memory": {
      "command": "npx",
      "args": [
        "-y",
        "bitter-memory-mcp"
      ]
    }
  }
}
```

</details>

<details>
<summary><strong>OpenAI Codex CLI / Desktop App (<code>~/.codex/config.toml</code>)</strong></summary>

```toml
[mcp_servers.local-memory]
command = "npx"
args = ["-y", "bitter-memory-mcp"]
```

</details>

<details>
<summary><strong>Cursor (<code>~/.cursor/mcp.json</code>)</strong></summary>

```json
{
  "mcpServers": {
    "local-memory": {
      "command": "npx",
      "args": [
        "-y",
        "bitter-memory-mcp"
      ]
    }
  }
}
```

</details>

<details>
<summary><strong>DSH (<code>~/.dsh/profiles/desktop/cordis.patch.yml</code>)</strong></summary>

```yaml
- insert:
    - id: mcp-local-memory
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: local-memory
        transport: stdio
        command: npx
        args:
          - '-y'
          - 'bitter-memory-mcp'
```

</details>

> [!TIP]
> **Make your agents query `local-memory` automatically (L0 routing rule)**
>
> Add these 3 lines to your global `CLAUDE.md`, `GEMINI.md`, `AGENTS.md`, or `USER.md`:
> ```markdown
> - When a task involves domain concepts, project architecture/pitfalls, or personal notes, query `local-memory` first (`notes_search` → `note_read`).
> - When resuming work from another coding agent or checking past decisions/errors, query `local-memory` (`sessions_list` / `sessions_search` → `sessions_read`).
> - If notes or past logs conflict with current source code, always trust live code and tests.
> ```

---

## MCP Tools

All **7 tools are strictly read-only against your source logs and Markdown files**. MCP `annotations.readOnlyHint` is set to `false` because queries lazily refresh the local SQLite cache index (never modifying any agent transcript or KB note):

| Tool | Description | Typical Hop |
| :--- | :--- | :---: |
| `memory_status` | Sync health, DB & WAL size, per-agent session/event counts, and KB note counts | Status |
| `sessions_list` | Browse recent sessions across all 7 agents (`tool`, `repo`, `since`, `until`, `keyword`) with cursor pagination via `next_cursor` | 1-hop |
| `sessions_search` | Full-text search across raw logs (`FTS5 trigram` + 1–2 char bigram index, bounded scan fallback) returning snippets & `seq` | 1-hop |
| `sessions_read` | Read verbatim events from `session_uid` in a bounded `from_seq..to_seq` window (max 200) | 2-hop |
| `notes_search` | Search configured Markdown/Obsidian knowledge bases & tool memories (`query`, `source`, `repo`); returns `note_uid` + 1-based `match_line` | 1-hop |
| `note_read` | Read verbatim line ranges of an indexed Markdown note (max 500 lines, sandboxed) | 2-hop |
| `sessions_query` | Run bounded, streaming read-only SQL (`SELECT`, `WITH`, `EXPLAIN`, allowlisted `PRAGMA`) | Power |

---

## Configuration Reference

Lookup order: `LOCAL_MEMORY_CONFIG` env → `<package-root>/config.json` (gitignored; only applies to source clones, **not** the caller's `cwd` under `npx`) → `~/.local-memory/config.json` → zero-config defaults.

<details>
<summary><strong>Starter <code>config.example.json</code>, optional KB example &amp; environment variables</strong></summary>

`knowledgeBases` defaults to `[]` in `config.example.json` — leave it empty if you only need cross-agent session memory and built-in agent memory files.

```json
{
  "dbPath": "~/.local-memory/memory.db",
  "syncTtlMs": 20000,
  "noteMaxChars": 524288,
  "enabledTools": ["claude-code", "codex", "antigravity", "qoder", "dsh", "workbuddy", "cursor"],
  "toolPaths": {
    "claude-code": { "sessionsDir": "~/.claude/projects" },
    "qoder": { "sessionsDirs": ["~/.qoder-cn/projects", "~/.qoder/projects"] }
  },
  "knownRepos": ["my-backend-service", "my-frontend-app"],
  "repoAliases": {},
  "workspaceRoots": ["~/workspace"],
  "knowledgeBases": [],
  "extraNoteDirs": [],
  "extraNoteFiles": []
}
```

Optional: to attach a plain Markdown directory (`~/notes` or project `docs/`), or a partitioned folder / Obsidian vault, populate `knowledgeBases`:

```json
"knowledgeBases": [
  { "path": "~/notes", "defaultSource": "kb-note" },
  {
    "path": "~/Documents/ObsidianVault",
    "defaultSource": "kb-note",
    "maxChars": 524288,
    "skipDirs": [".git", ".obsidian", ".trash", "node_modules", "__pycache__"],
    "skipFilenameContains": ["template"],
    "rules": [
      { "prefix": "02_Distilled/", "source": "kb-distilled" },
      { "prefix": "05_Projects/", "source": "kb-repo-wiki" }
    ]
  }
]
```

**Environment variable overrides:**
- `LOCAL_MEMORY_CONFIG` — Explicit path to `config.json`
- `LOCAL_MEMORY_DB_PATH` — Override SQLite database path
- `LOCAL_MEMORY_SYNC_TTL_MS` — Auto-sync freshness TTL in ms (default `20000`)
- `CODEX_HOME` — Codex home directory containing `sessions/` and `AGENTS.md` (optional)
- `LOCAL_MEMORY_DEBUG=1` — Emit sync diagnostics to `stderr`
- `LOCAL_MEMORY_STRICT_REPO=1` — Opt-in strict multi-repo isolation (default `false`; requires `repo` or `LOCAL_MEMORY_DEFAULT_REPO`, blocks cross-repo reads unless `cross_repo: true`, and disables `sessions_query` by default)
- `LOCAL_MEMORY_DEFAULT_REPO` — Pin this server instance to one repository in strict mode (normalized via `repoAliases`; also configurable as `defaultRepo` in `config.json`). When set, explicit `repo` overrides are rejected unless `cross_repo: true` is passed.
- `LOCAL_MEMORY_ALLOW_QUERY_IN_STRICT_REPO=1` — Re-enable `sessions_query` when strict repo mode is active (default `false`)

**CLI commands:**
```bash
npx -y bitter-memory-mcp                  # Start stdio MCP server (or: node --no-warnings bin/cli.mjs)
npx -y bitter-memory-mcp sync             # Incremental sync
npx -y bitter-memory-mcp sync --full      # Full rebuild + stale reclamation
npx -y bitter-memory-mcp status           # Print JSON DB summary
npx -y bitter-memory-mcp doctor           # Read-only health check: runtime, config, DB, agent & KB paths (exit 1 on failures)
npx -y bitter-memory-mcp init-config      # Create ~/.local-memory/config.json
npx -y bitter-memory-mcp --version        # Print version
npx -y bitter-memory-mcp --help           # Print CLI usage
```

</details>

---

## Security by Default

| Risk Area | Built-in Defense |
| :--- | :--- |
| **SQL Injection / Mutations** | Dedicated `{ readOnly: true }` handle + `PRAGMA query_only = ON` + comment/literal-stripping validator blocking multi-statements, DML/DDL, `PRAGMA` setters, `load_extension`, and `randomblob`/`zeroblob` |
| **OOM on Large Queries** | `stmt.iterate()` streaming with hard `max_rows <= 200` and `24 KB` response cap (including oversized single-row clipping) |
| **Arbitrary File Read / Symlinks** | `note_read` enforces `lstat` symlink rejection, `realpath` root-directory allowlist, and a `4 MB` size limit (both on ingest and read) |
| **Secret Leakage** | Strict `O(n)` linear PEM private-key scanner (zero regex backtracking) + scrubbing for API keys, JWTs, Bearer/Basic headers, URL credentials, and English/Chinese password/token assignments |
| **Concurrent Multi-Tool Access** | SQLite WAL + `busy_timeout = 8000` + lock-free TTL fast path + token-verified cross-process `.sync.lock` + transient I/O deletion protection |

---

## Roadmap

- [x] Byte-offset incremental tail reader for multi-MB active session files (`v0.4.0`)
- [ ] Additional agent/editor adapters on demand (as coding-agent adoption shifts)
- [ ] Optional MCP `resources` exposure for pinned L1 note indexes
- [x] npm package `bitter-memory-mcp` for one-line `npx -y bitter-memory-mcp` launch (`v0.4.1`)
- [x] Listed on the official MCP Registry as `io.github.BigApple12138/local-memory-mcp` (`v0.4.2`)
- [x] Indexed 1–2 char short-term search via compact FTS5 unigram+bigram index (`v0.5.0`)
- [x] `sessions_list` cursor pagination + `note_uid` / `match_line` citations in `notes_search` (`v0.5.0`)
- [x] `doctor` CLI health check (`v0.5.0`)
- [x] Opt-in strict repo isolation mode with `defaultRepo` pinning and `cross_repo` escape hatch (`v0.6.0`)
- [x] Cursor (VS Code storage) adapter with real `cursorDiskKV`/`bubbleId` parsing (`v0.6.0`)
- [x] Modular `src/adapters/*` layout, native `node:test` suite, Cursor WAL sync & chronological sorting, Node 22/24 CI & governance docs (`v0.7.0`)

<details>
<summary><strong>Explore on MCP Directories (Glama / M8ven / mcpservers.org)</strong></summary>

Browse this server's tool definitions, check its quality score, or try it in [MCP Inspector](https://glama.ai/mcp/inspector) via its listing on [Glama (`BigApple12138/local-memory-mcp`)](https://glama.ai/mcp/servers/BigApple12138/local-memory-mcp).

Check the independent code-security grading on [M8ven Trust Index (`local-memory-mcp`)](https://m8ven.ai/mcp/bigapple12138/local-memory-mcp).

See the quick-start card on [mcpservers.org (`local-memory-mcp`)](https://mcpservers.org/servers/bigapple12138/local-memory-mcp).

Published to the [official MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.BigApple12138/local-memory-mcp`.

</details>

---

## Contributing & License

Issues, new agent log parsers, and PRs are welcome — run `npm test` before submitting.

Released under the [MIT License](LICENSE). If this saved you from repeating yourself across AI coding tools, consider giving it a ⭐!
