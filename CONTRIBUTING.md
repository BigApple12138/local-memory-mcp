# Contributing to `local-memory-mcp`

Thank you for your interest in contributing! This project follows a lightweight **GitHub Flow** and prioritizes **zero external dependencies**, **strict read-only safety**, and **cross-platform reliability** (Windows, macOS, Linux).

## Branch & PR Workflow

1. **Never develop directly on `main`.** Always branch off the latest `main`:
   - `feat/<short-name>` — new agent parsers, tools, or features
   - `fix/<short-name>` — bug fixes and security hardening
   - `docs/<short-name>` — README and documentation updates
   - `chore/<short-name>` — CI, tooling, and release tasks
2. Keep changes focused and run the full isolated test suite before opening a PR:
   ```bash
   npm test
   ```
3. Open a Pull Request targeting `main`. Wait for the **3-OS × Node.js 22/24 GitHub Actions CI (`ubuntu-latest`, `windows-latest`, `macos-latest`)** to pass before merging.
4. PRs are merged via **Squash & Merge** to keep `main` history clean and linear.

## Guardrails

- **Zero npm runtime dependencies**: Stick to built-in `node:*` modules (Node.js >= 22.15).
- **Never commit private files**: `config.json`, `*.db*`, `*.sqlite*`, `*.sync.lock`, and `.env*` are gitignored and must never enter commit history.
- **No hardcoded local paths or personal repo names**: All machine-specific settings belong in `config.json` (documented via `config.example.json`).
- **Tests must stay 100% isolated**: Use `os.tmpdir()` synthetic fixtures via `test/helpers.mjs` in `test/*.test.mjs` (`node:test`) so `npm test` never touches a developer's real database or home directory.
- **Add negative tests for security/sandbox changes**: Any change to `sessions_query`, `note_read`, or `redactSecrets` must include regression assertions.

## Adding a New Coding Agent Parser

1. Add the agent's default session path under `defaultToolPaths()` in `src/config.mjs` and include its slug in `DEFAULT_TOOLS`.
2. Add a focused adapter module in `src/adapters/<agent>.mjs` (always passing extracted content through `redactSecrets` and `cleanInjectedNoise`), and register it in `src/adapters/index.mjs`.
3. Add a synthetic fixture in `test/helpers.mjs` and search/read assertions in `test/adapters.test.mjs` / `test/mcp-security.test.mjs`.
4. Document the new agent in `README.md`, `README.zh-CN.md`, `package.json`, `server.json`, and `docs/banner.svg`.
