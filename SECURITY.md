# Security Policy

## Supported Versions

Only the latest minor release line receives security fixes:

| Version | Supported |
| :--- | :---: |
| `0.7.x` | Yes |
| `< 0.7.0` | No |

## Security Architecture

`local-memory-mcp` (`bitter-memory-mcp`) is designed as a **100% local, zero-dependency, read-only-toward-sources** MCP server:

- **No network egress**: Never uploads transcripts, notes, or telemetry anywhere.
- **SQLite query sandbox**: `sessions_query` opens a dedicated `{ readOnly: true }` connection with `PRAGMA query_only = ON`, strips comments/string literals before keyword validation, blocks multi-statements/DDL/DML/`load_extension`/`randomblob`/`zeroblob`, and streams results with hard row (`<= 200`) and output (`24,000` UTF-16 code units) caps.
- **File read sandbox**: `note_read` enforces `lstat` symlink rejection, `realpathSync.native` root-directory allowlists, and a `4 MB` file-size ceiling.
- **Linear secret redaction**: Single-pass `O(n)` PEM private-key scanning (no regex backtracking) plus scrubbing for API keys, JWTs, auth headers, URL credentials, and English/Chinese password/token assignments.
- **Opt-in repo isolation**: Enable `LOCAL_MEMORY_STRICT_REPO=1` with `LOCAL_MEMORY_DEFAULT_REPO` to lock an MCP server instance to a single repository and disable `sessions_query` by default.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report suspected vulnerabilities privately via [GitHub Security Advisories](https://github.com/BigApple12138/local-memory-mcp/security/advisories/new) with:

1. Affected version, OS, and Node.js version.
2. Minimal reproduction steps or synthetic payload (never include real secrets or private logs).
3. Impact assessment and suggested fix, if available.

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.
