# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.7.0] - 2026-12-29

### Changed
- Modularized agent log parsers out of `src/ingest.mjs` into `src/adapters/*.mjs` (zero public API changes).
- Cursor prefix-scan fallback (`bubbleId:<composerId>:*`) now reads up to 2,000 bubbles and sorts chronologically by timestamp.
- Migrated monolithic `test/selftest.mjs` into modular Node built-in `node:test` suites (`test/unit.test.mjs`, `test/adapters.test.mjs`, `test/mcp-security.test.mjs`).
- Expanded GitHub Actions CI matrix to Node.js 22 and 24 across Linux, Windows, and macOS.

### Added
- `CHANGELOG.md`, `SECURITY.md`, GitHub Issue templates, and Pull Request template.

### Fixed
- Added SQLite WAL-aware change detection (`sqliteCombinedStat`) for Cursor `state.vscdb` + `-wal` files.
- Fixed `doctor` reporting false warnings on multi-candidate `sessionsDirs` (e.g. Qoder CN/intl) while still warning on existing unreadable paths and non-`ENOENT` errors.
- Added `include_global` symmetry to `note_read` in strict repo mode, updated unknown MCP `protocolVersion` fallback to `2025-06-18`, and added `EPIPE` / `SIGINT` / `SIGTERM` shutdown guards.
- Synchronized 7-agent metadata and strict-repo env vars across `package.json`, `server.json`, `bin/cli.mjs`, `README.md`, `README.zh-CN.md`, `docs/banner.svg`, and CI.

## [0.6.0] - 2026-12-28

### Added
- Opt-in strict multi-repo isolation mode (`LOCAL_MEMORY_STRICT_REPO`, `LOCAL_MEMORY_DEFAULT_REPO` pinning, `cross_repo` escape hatch, `include_global`, and `sessions_query` lock by default).
- Zero-dependency read-only Cursor (VS Code storage) adapter reading `cursorDiskKV` / `bubbleId:*` and preserving indexed history on DB read errors.

### Fixed
- Pinned strict repo mode to `defaultRepo` and rejected conflicting `repo` overrides unless `cross_repo: true`.

## [0.5.0] - 2026-12-28

### Added
- Compact FTS5 unigram+bigram index (`events_short_fts` / `notes_short_fts`) for fast 1–2 char CJK/Latin search.
- Cursor pagination (`cursor` / `next_cursor`) in `sessions_list`.
- `note_uid` and 1-based line-aligned `match_line` citations in `notes_search`.
- Read-only `bitter-memory-mcp doctor` CLI health check.

### Fixed
- Atomic note deletion and line-number alignment across leading blanks and multi-line redacted PEM blocks.

## [0.4.2] - 2026-12-28

### Added
- Official MCP Registry metadata (`server.json` for `io.github.BigApple12138/local-memory-mcp`).
- Explicit MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) reflecting lazy local-index syncing.

## [0.4.1] - 2026-12-24

### Added
- Publish-ready `bitter-memory-mcp` npm package for zero-clone `npx -y bitter-memory-mcp` execution.
- Glama MCP directory listing and zero-KB regression tests.

## [0.4.0] - 2026-12-23

### Added
- O(delta) byte-offset tail-append ingestion guarded by dual 4 KB head/pre-cursor anchors.
- 512 KB full-text note indexing and bounded short-term search scan fallback.

### Fixed
- Preserved `idx_events_created` query plan, mixed-script Unicode case folding, and macOS case-sensitive root checks.

## [0.3.0] - 2026-12-23

### Added
- 3-OS GitHub Actions CI matrix (`ubuntu-latest`, `windows-latest`, `macos-latest`), `CONTRIBUTING.md`, and bilingual README architecture documentation.
