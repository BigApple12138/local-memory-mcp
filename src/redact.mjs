// Generic secret scrubbing, noise stripping, safe UTF-16 slicing, ISO time normalization, and config-driven repo inference.
import path from 'node:path';

export const MAX_NOTE_FILE_BYTES = 4 * 1024 * 1024;
const SK_KEY_RE = /\b(sk-(?:live_|test_)?[A-Za-z0-9._-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,})\b/g;
const PROVIDER_TOKEN_RE = /\b(ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{30,}|npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{20,})\b/g;
const CLOUD_KEY_RE = /\b((?:AKIA|ASIA)[0-9A-Z]{16}|LTAI[A-Za-z0-9]{16,})\b/g;
const AUTH_HEADER_RE = /\b((?:Bearer|Basic)\s+)[A-Za-z0-9._\-+/=]{16,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const URL_CRED_RE = /\b([a-z][a-z0-9+.-]{1,12}:\/\/[^/\s:@]{1,64}:)([^/\s]{4,128})(@[A-Za-z0-9._-]+)/gi;
const KV_SECRET_RE = /((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|password|passwd|private[_-]?token|密码|密钥|口令|令牌)\s*[:=：＝]\s*["']?)([^\s"',;}{，。；]{6,})/gi;

// Strict single-pass O(n) linear scanner for PEM private key blocks (zero regex backtracking / ReDoS impossible).
function redactPrivateKeysLinear(text) {
  if (!text.includes('-----BEGIN') || !text.includes('-----END')) return text;
  let out = '';
  let cursor = 0;
  let nextEnd = -2; // cached position of next '-----END' >= bodyStart
  const maxBody = 65536;
  while (cursor < text.length) {
    const start = text.indexOf('-----BEGIN', cursor);
    if (start === -1) {
      out += text.slice(cursor);
      break;
    }
    const headerEnd = text.indexOf('PRIVATE KEY-----', start + 10);
    if (headerEnd === -1 || headerEnd - (start + 10) > 28) {
      out += text.slice(cursor, start + 10);
      cursor = start + 10;
      continue;
    }
    const bodyStart = headerEnd + 'PRIVATE KEY-----'.length;
    if (nextEnd < bodyStart && nextEnd !== -1) {
      nextEnd = text.indexOf('-----END', bodyStart);
    }
    if (nextEnd === -1) {
      // No more END markers anywhere in the remainder of text
      out += text.slice(cursor);
      break;
    }
    if (nextEnd > bodyStart + maxBody) {
      out += text.slice(cursor, bodyStart);
      cursor = bodyStart;
      continue;
    }
    const endTail = text.indexOf('PRIVATE KEY-----', nextEnd + 8);
    if (endTail === -1 || endTail - (nextEnd + 8) > 28) {
      // Advance nextEnd past this non-private-key END marker
      nextEnd = text.indexOf('-----END', nextEnd + 8);
      out += text.slice(cursor, bodyStart);
      cursor = bodyStart;
      continue;
    }
    const endOffset = endTail + 'PRIVATE KEY-----'.length;
    const blockNewlines = (text.slice(start, endOffset).match(/\n/g) || []).length;
    out += text.slice(cursor, start) + '[REDACTED_PRIVATE_KEY]' + '\n'.repeat(blockNewlines);
    cursor = endOffset;
  }
  return out;
}

export function redactSecrets(text) {
  if (!text || typeof text !== 'string') return '';
  let out = redactPrivateKeysLinear(text);
  out = out.replace(SK_KEY_RE, '[REDACTED_SK_KEY]');
  out = out.replace(PROVIDER_TOKEN_RE, '[REDACTED_TOKEN]');
  out = out.replace(CLOUD_KEY_RE, '[REDACTED_CLOUD_KEY]');
  out = out.replace(AUTH_HEADER_RE, '$1[REDACTED_TOKEN]');
  out = out.replace(JWT_RE, '[REDACTED_JWT]');
  out = out.replace(URL_CRED_RE, '$1[REDACTED]$3');
  out = out.replace(KV_SECRET_RE, '$1[REDACTED]');
  return out;
}

export function cleanInjectedNoise(text) {
  if (!text || typeof text !== 'string') return '';
  let out = text;
  out = out.replace(/<system-reminder[^>]*>[\s\S]*?<\/system-reminder>/gi, '');
  out = out.replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '');
  out = out.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '');
  out = out.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '');
  out = out.trim();

  const wholeWrap = out.match(/^<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>$/i);
  if (wholeWrap) {
    out = wholeWrap[1].trim();
  } else if (out.includes('<USER_REQUEST>')) {
    out = out.replace(/<\/?USER_REQUEST>/gi, '').trim();
  }
  return out;
}

export function safeSliceStart(text, maxUnits) {
  if (!text || text.length <= maxUnits) return text || '';
  let end = Math.max(0, maxUnits);
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

export function safeSliceEnd(text, maxUnits) {
  if (!text || text.length <= maxUnits) return text || '';
  let start = Math.max(0, text.length - maxUnits);
  if (start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  }
  return text.slice(start);
}

export function clipText(text, maxChars = 12000) {
  if (!text) return '';
  if (text.length <= maxChars) return text;
  const headLen = Math.floor(maxChars * 0.75);
  const tailLen = Math.max(100, maxChars - headLen - 48);
  const head = safeSliceStart(text, headLen);
  const tail = safeSliceEnd(text, tailLen);
  const omitted = Math.max(0, text.length - head.length - tail.length);
  return `${head}\n...[truncated ${omitted} chars]...\n${tail}`;
}

export function inferRepo(dirOrCwd, extraText = '', opts = {}) {
  const knownRepos = opts.knownRepos || [];
  const repoAliases = opts.repoAliases || {};
  const workspaceRoots = (opts.workspaceRoots || []).map((r) => r.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase());

  const normDir = (dirOrCwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const normDirLower = normDir.toLowerCase();

  // 1. Path-based alias & known repo match first
  for (const [alias, canonical] of Object.entries(repoAliases)) {
    const a = alias.toLowerCase();
    if (normDirLower.includes(`/${a}/`) || normDirLower.endsWith(`/${a}`) || normDirLower === a) {
      return canonical;
    }
  }
  for (const repo of knownRepos) {
    const r = repo.toLowerCase();
    if (normDirLower.includes(`/${r}/`) || normDirLower.endsWith(`/${r}`) || normDirLower === r) {
      return repo;
    }
  }

  // 2. Workspace root recognition & directory basename fallback (never return a filename with extension)
  if (normDir) {
    if (workspaceRoots.includes(normDirLower)) return 'workspace-root';
    const parts = normDir.split('/').filter(Boolean);
    let candidate = parts[parts.length - 1] || '';
    if (/\.[a-z0-9]{1,8}$/i.test(candidate) && parts.length >= 2) {
      candidate = parts[parts.length - 2];
    }
    if (candidate && !/^[0-9]{2}_/.test(candidate)) {
      return candidate;
    }
  }

  // 3. Last resort: scan extraText for configured knownRepos
  const lowerExtra = (extraText || '').toLowerCase();
  for (const repo of knownRepos) {
    if (lowerExtra.includes(repo.toLowerCase())) return repo;
  }
  return '';
}

export function extractFileMentions(text) {
  if (!text) return [];
  const matches = new Set();
  // Avoid matching URL schemes like https:// by requiring non-word char before drive letter
  const re = /(?:(?<![A-Za-z0-9_])[A-Za-z]:\\[^\s"'`<>|)\]]+|(?:^|[\s(`"'])(?:src|scripts|docs|frontend|backend|app|lib|pkg|cmd|tests|packages)[\\/][^\s"'`<>|)\]]+\.[a-zA-Z0-9]{1,8})/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const p = m[0].trim().replace(/^[\s(`"']+/, '').replace(/[.,;:]+$/, '');
    if (p.length >= 4 && p.length <= 220) matches.add(p);
    if (matches.size >= 20) break;
  }
  return Array.from(matches);
}

// Strict ISO-8601 UTC normalization; supports seconds, ms, us, ns and rejects unparseable strings.
export function toIsoTime(ts) {
  if (ts === null || ts === undefined || ts === '') return '';
  let ms = NaN;
  if (typeof ts === 'number') {
    if (!Number.isFinite(ts) || ts <= 0) return '';
    if (ts < 1e11) ms = ts * 1000;
    else if (ts < 1e14) ms = ts;
    else if (ts < 1e17) ms = ts / 1000;
    else if (ts < 1e20) ms = ts / 1e6;
    else return '';
  } else if (typeof ts === 'string') {
    const trimmed = ts.trim();
    if (!trimmed) return '';
    if (/^\d{10,19}$/.test(trimmed)) return toIsoTime(Number(trimmed));
    if (!/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return '';
    ms = Date.parse(trimmed);
  } else {
    return '';
  }

  if (!Number.isFinite(ms) || ms < 946684800000 || ms > 4102444800000) return '';
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

export function maxIso(a, b) {
  if (!a) return b || '';
  if (!b) return a;
  return b > a ? b : a;
}

export function normalizeDateBound(val, isUpper = false) {
  if (!val || typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return isUpper ? `${trimmed}T23:59:59.999Z` : `${trimmed}T00:00:00.000Z`;
  }
  return toIsoTime(trimmed);
}

export function normalizePathKey(p) {
  if (!p) return '';
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
