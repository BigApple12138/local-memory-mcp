// Zero-hardcoding configuration loader for local-memory-mcp.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_TOOLS = ['claude-code', 'codex', 'antigravity', 'qoder', 'dsh', 'workbuddy', 'cursor'];
export const DEFAULT_NOTE_MAX_CHARS = 524288; // 512 KB full-text indexing (avoids mid-doc blind spots)

export function expandHome(p, baseDir = '') {
  if (!p || typeof p !== 'string') return '';
  const trimmed = p.trim();
  if (!trimmed) return '';
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  if (baseDir && !path.isAbsolute(trimmed)) {
    return path.resolve(baseDir, trimmed);
  }
  return path.resolve(trimmed);
}

function defaultCursorWorkspaceStorage(home) {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ? expandHome(process.env.APPDATA) : path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'Cursor', 'User', 'workspaceStorage');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Cursor', 'User', 'workspaceStorage');
  }
  const xdg = process.env.XDG_CONFIG_HOME ? expandHome(process.env.XDG_CONFIG_HOME) : path.join(home, '.config');
  return path.join(xdg, 'Cursor', 'User', 'workspaceStorage');
}

export function normalizeRepoName(rawName, repoAliases = {}) {
  if (!rawName || typeof rawName !== 'string') return '';
  const cleaned = rawName.trim();
  if (!cleaned) return '';
  const mapped = repoAliases?.[cleaned.toLowerCase()];
  return mapped ? String(mapped).trim() : cleaned;
}

function parseEnvBool(val, fallback = false) {
  if (val === undefined || val === null || val === '') return Boolean(fallback);
  const v = String(val).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return Boolean(fallback);
}

function defaultToolPaths(home) {
  const codexHome = process.env.CODEX_HOME ? expandHome(process.env.CODEX_HOME) : path.join(home, '.codex');
  return {
    'claude-code': {
      sessionsDir: path.join(home, '.claude', 'projects'),
      noteDirs: [],
      noteFiles: [path.join(home, '.claude', 'CLAUDE.md')],
    },
    codex: {
      sessionsDir: path.join(codexHome, 'sessions'),
      noteDirs: [],
      noteFiles: [path.join(codexHome, 'AGENTS.md')],
    },
    antigravity: {
      sessionsDir: path.join(home, '.gemini', 'antigravity', 'brain'),
      noteDirs: [],
      noteFiles: [],
    },
    qoder: {
      sessionsDirs: [
        path.join(home, '.qoder-cn', 'projects'),
        path.join(home, '.qoder', 'projects'),
      ],
      noteDirs: [path.join(home, '.qoder-cn', 'memory')],
      noteFiles: [],
    },
    dsh: {
      sessionsDir: path.join(home, '.dsh', 'sessions'),
      noteDirs: [],
      noteFiles: [],
    },
    workbuddy: {
      sessionsDir: path.join(home, '.workbuddy', 'projects'),
      noteDirs: [path.join(home, '.workbuddy', 'memory')],
      noteFiles: [path.join(home, '.workbuddy', 'MEMORY.md')],
    },
    cursor: {
      sessionsDir: defaultCursorWorkspaceStorage(home),
      noteDirs: [],
      noteFiles: [],
    },
  };
}

export function resolveConfigPath() {
  if (process.env.LOCAL_MEMORY_CONFIG) {
    return expandHome(process.env.LOCAL_MEMORY_CONFIG);
  }
  const projectCfg = path.join(PROJECT_ROOT, 'config.json');
  if (fs.existsSync(projectCfg)) return projectCfg;
  const userCfg = path.join(os.homedir(), '.local-memory', 'config.json');
  if (fs.existsSync(userCfg)) return userCfg;
  return '';
}

function mergeToolPaths(defaults, overrides = {}, baseDir = '') {
  const merged = {};
  for (const [tool, def] of Object.entries(defaults)) {
    const ov = overrides?.[tool] || {};
    const out = { ...def };
    if (ov.sessionsDir !== undefined) {
      const expanded = ov.sessionsDir ? expandHome(ov.sessionsDir, baseDir) : '';
      out.sessionsDir = expanded;
      if (Array.isArray(def.sessionsDirs) && ov.sessionsDirs === undefined) {
        out.sessionsDirs = expanded ? [expanded] : [];
      }
    }
    if (Array.isArray(ov.sessionsDirs)) {
      out.sessionsDirs = ov.sessionsDirs.filter(Boolean).map((p) => expandHome(p, baseDir));
    }
    if (Array.isArray(ov.noteDirs)) out.noteDirs = ov.noteDirs.filter(Boolean).map((p) => expandHome(p, baseDir));
    if (Array.isArray(ov.noteFiles)) out.noteFiles = ov.noteFiles.filter(Boolean).map((p) => expandHome(p, baseDir));
    if (ov.globalStorageDb !== undefined) {
      out.globalStorageDb = ov.globalStorageDb ? expandHome(ov.globalStorageDb, baseDir) : '';
    }
    merged[tool] = out;
  }
  return merged;
}

export function loadConfig(explicitPath = '') {
  const home = os.homedir();
  const configPath = explicitPath ? expandHome(explicitPath) : resolveConfigPath();
  const baseDir = configPath ? path.dirname(configPath) : '';
  let raw = {};
  if (configPath) {
    if (fs.existsSync(configPath)) {
      try {
        raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      } catch (err) {
        throw new Error(`Failed to parse config file ${configPath}: ${err.message}`);
      }
    } else if (process.env.LOCAL_MEMORY_DEBUG === '1') {
      process.stderr.write(`[local-memory-mcp] config not found: ${configPath}, using defaults\n`);
    }
  }

  const envDb = process.env.LOCAL_MEMORY_DB_PATH;
  const rawDbPath = typeof raw.dbPath === 'string' && raw.dbPath.trim() ? raw.dbPath : '';
  const dbPath = envDb
    ? expandHome(envDb)
    : expandHome(rawDbPath || path.join(home, '.local-memory', 'memory.db'), baseDir);

  const envTtl = process.env.LOCAL_MEMORY_SYNC_TTL_MS !== undefined
    ? Number(process.env.LOCAL_MEMORY_SYNC_TTL_MS)
    : undefined;
  const rawTtl = envTtl !== undefined ? envTtl : Number(raw.syncTtlMs ?? 20000);
  const syncTtlMs = Number.isFinite(rawTtl) && rawTtl >= 0 ? rawTtl : 20000;

  const rawNoteMax = Number(raw.noteMaxChars ?? DEFAULT_NOTE_MAX_CHARS);
  const noteMaxChars = Number.isFinite(rawNoteMax)
    ? Math.max(4000, Math.min(Math.trunc(rawNoteMax), 1048576))
    : DEFAULT_NOTE_MAX_CHARS;

  let enabledTools;
  if (Array.isArray(raw.enabledTools)) {
    if (raw.enabledTools.length === 0) {
      enabledTools = [];
    } else {
      const filtered = raw.enabledTools.map((t) => String(t).toLowerCase()).filter((t) => DEFAULT_TOOLS.includes(t));
      enabledTools = filtered.length ? filtered : [...DEFAULT_TOOLS];
    }
  } else {
    enabledTools = [...DEFAULT_TOOLS];
  }

  const knownRepos = Array.isArray(raw.knownRepos)
    ? raw.knownRepos.map((r) => String(r).trim()).filter(Boolean)
    : [];

  const repoAliases = {};
  if (raw.repoAliases && typeof raw.repoAliases === 'object') {
    for (const [k, v] of Object.entries(raw.repoAliases)) {
      if (k && v) repoAliases[String(k).trim().toLowerCase()] = String(v).trim();
    }
  }

  const workspaceRoots = Array.isArray(raw.workspaceRoots)
    ? raw.workspaceRoots.filter(Boolean).map((p) => expandHome(p, baseDir))
    : [];

  const knowledgeBases = Array.isArray(raw.knowledgeBases)
    ? raw.knowledgeBases
        .filter((kb) => kb && kb.path)
        .map((kb) => ({
          path: expandHome(kb.path, baseDir),
          defaultSource: String(kb.defaultSource || 'kb-note').toLowerCase(),
          maxChars: Number.isFinite(Number(kb.maxChars))
            ? Math.max(4000, Math.min(Math.trunc(Number(kb.maxChars)), 1048576))
            : noteMaxChars,
          skipDirs: Array.isArray(kb.skipDirs)
            ? kb.skipDirs
            : ['.git', '.obsidian', '.trash', 'node_modules', '__pycache__'],
          skipFilenameContains: Array.isArray(kb.skipFilenameContains) ? kb.skipFilenameContains : [],
          rules: Array.isArray(kb.rules)
            ? kb.rules
                .filter((r) => r && r.prefix && r.source)
                .map((r) => {
                  const p = String(r.prefix).replace(/\\/g, '/').replace(/^\/+/, '');
                  return {
                    prefix: p.endsWith('/') ? p : `${p}/`,
                    source: String(r.source).toLowerCase(),
                  };
                })
            : [],
        }))
    : [];

  const extraNoteDirs = Array.isArray(raw.extraNoteDirs)
    ? raw.extraNoteDirs
        .filter((d) => d && d.path && d.source)
        .map((d) => ({ path: expandHome(d.path, baseDir), source: String(d.source).toLowerCase() }))
    : [];

  const extraNoteFiles = Array.isArray(raw.extraNoteFiles)
    ? raw.extraNoteFiles
        .filter((f) => f && f.path && f.source)
        .map((f) => ({ path: expandHome(f.path, baseDir), source: String(f.source).toLowerCase() }))
    : [];

  const strictRepo = parseEnvBool(process.env.LOCAL_MEMORY_STRICT_REPO, Boolean(raw.strictRepo));
  const rawDefaultRepo = process.env.LOCAL_MEMORY_DEFAULT_REPO !== undefined
    ? process.env.LOCAL_MEMORY_DEFAULT_REPO
    : (typeof raw.defaultRepo === 'string' ? raw.defaultRepo : '');
  const defaultRepo = normalizeRepoName(rawDefaultRepo, repoAliases);
  const allowQueryInStrictRepo = parseEnvBool(
    process.env.LOCAL_MEMORY_ALLOW_QUERY_IN_STRICT_REPO,
    Boolean(raw.allowQueryInStrictRepo)
  );

  return {
    configPath,
    dbPath,
    syncTtlMs,
    noteMaxChars,
    enabledTools,
    toolPaths: mergeToolPaths(defaultToolPaths(home), raw.toolPaths, baseDir),
    knownRepos,
    repoAliases,
    workspaceRoots,
    knowledgeBases,
    extraNoteDirs,
    extraNoteFiles,
    strictRepo,
    defaultRepo,
    allowQueryInStrictRepo,
  };
}
