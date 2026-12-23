// Zero-hardcoding configuration loader for local-memory-mcp.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_TOOLS = ['claude-code', 'codex', 'antigravity', 'qoder', 'dsh', 'workbuddy'];

export function expandHome(p) {
  if (!p || typeof p !== 'string') return '';
  const trimmed = p.trim();
  if (!trimmed) return '';
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function defaultToolPaths(home) {
  return {
    'claude-code': {
      sessionsDir: path.join(home, '.claude', 'projects'),
      noteDirs: [],
      noteFiles: [path.join(home, '.claude', 'CLAUDE.md')],
    },
    codex: {
      sessionsDir: path.join(home, '.codex', 'sessions'),
      noteDirs: [],
      noteFiles: [path.join(home, '.codex', 'AGENTS.md')],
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

function mergeToolPaths(defaults, overrides = {}) {
  const merged = {};
  for (const [tool, def] of Object.entries(defaults)) {
    const ov = overrides?.[tool] || {};
    const out = { ...def };
    if (ov.sessionsDir !== undefined) {
      const expanded = ov.sessionsDir ? expandHome(ov.sessionsDir) : '';
      out.sessionsDir = expanded;
      // Also allow singular sessionsDir to override plural sessionsDirs (e.g. qoder)
      if (Array.isArray(def.sessionsDirs) && ov.sessionsDirs === undefined) {
        out.sessionsDirs = expanded ? [expanded] : [];
      }
    }
    if (Array.isArray(ov.sessionsDirs)) {
      out.sessionsDirs = ov.sessionsDirs.filter(Boolean).map(expandHome);
    }
    if (Array.isArray(ov.noteDirs)) out.noteDirs = ov.noteDirs.filter(Boolean).map(expandHome);
    if (Array.isArray(ov.noteFiles)) out.noteFiles = ov.noteFiles.filter(Boolean).map(expandHome);
    merged[tool] = out;
  }
  return merged;
}

export function loadConfig(explicitPath = '') {
  const home = os.homedir();
  const configPath = explicitPath ? expandHome(explicitPath) : resolveConfigPath();
  let raw = {};
  if (configPath && fs.existsSync(configPath)) {
    try {
      raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (err) {
      throw new Error(`Failed to parse config file ${configPath}: ${err.message}`);
    }
  }

  const envDb = process.env.LOCAL_MEMORY_DB_PATH;
  const rawDbPath = typeof raw.dbPath === 'string' && raw.dbPath.trim() ? raw.dbPath : '';
  const dbPath = expandHome(envDb || rawDbPath || path.join(home, '.local-memory', 'memory.db'));

  const envTtl = process.env.LOCAL_MEMORY_SYNC_TTL_MS !== undefined
    ? Number(process.env.LOCAL_MEMORY_SYNC_TTL_MS)
    : undefined;
  const rawTtl = envTtl !== undefined ? envTtl : Number(raw.syncTtlMs ?? 20000);
  const syncTtlMs = Number.isFinite(rawTtl) && rawTtl >= 0 ? rawTtl : 20000;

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
    ? raw.workspaceRoots.filter(Boolean).map(expandHome)
    : [];

  const knowledgeBases = Array.isArray(raw.knowledgeBases)
    ? raw.knowledgeBases
        .filter((kb) => kb && kb.path)
        .map((kb) => ({
          path: expandHome(kb.path),
          defaultSource: String(kb.defaultSource || 'kb-note').toLowerCase(),
          maxChars: Number.isFinite(Number(kb.maxChars)) ? Math.max(2000, Math.min(Number(kb.maxChars), 200000)) : 80000,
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
        .map((d) => ({ path: expandHome(d.path), source: String(d.source).toLowerCase() }))
    : [];

  const extraNoteFiles = Array.isArray(raw.extraNoteFiles)
    ? raw.extraNoteFiles
        .filter((f) => f && f.path && f.source)
        .map((f) => ({ path: expandHome(f.path), source: String(f.source).toLowerCase() }))
    : [];

  return {
    configPath,
    dbPath,
    syncTtlMs,
    enabledTools,
    toolPaths: mergeToolPaths(defaultToolPaths(home), raw.toolPaths),
    knownRepos,
    repoAliases,
    workspaceRoots,
    knowledgeBases,
    extraNoteDirs,
    extraNoteFiles,
  };
}
