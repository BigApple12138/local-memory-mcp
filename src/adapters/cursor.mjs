// Cursor (VS Code storage) read-only SQLite adapter.
// Reads workspaceStorage/*/state.vscdb + sibling globalStorage/state.vscdb (cursorDiskKV / ItemTable)
// with WAL-aware change detection and chronological bubble sorting for prefix-scan fallback.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redactSecrets, cleanInjectedNoise, clipText, extractFileMentions, toIsoTime, maxIso, normalizePathKey } from '../redact.mjs';
import { safeLstat, sqliteCombinedStat, finalizeSession } from './common.mjs';

const CURSOR_PREFIX_SCAN_LIMIT = 2000;

function pickIsoTime(...candidates) {
  for (const val of candidates) {
    const iso = toIsoTime(val);
    if (iso) return iso;
  }
  return '';
}

export function decodeFileUriToPath(uri) {
  if (!uri || typeof uri !== 'string') return '';
  const trimmed = uri.trim();
  if (!trimmed.toLowerCase().startsWith('file://')) return trimmed;
  try {
    const u = new URL(trimmed);
    let p = decodeURIComponent(u.pathname || '');
    if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
    return p;
  } catch {
    return trimmed.replace(/^file:\/\/\/?/i, '');
  }
}

export function resolveCursorGlobalDbPath(workspaceDbPath, cfg) {
  const configured = cfg.toolPaths?.cursor?.globalStorageDb;
  if (configured) return configured;
  const wsStorageDir = path.dirname(path.dirname(workspaceDbPath));
  return path.resolve(wsStorageDir, '..', 'globalStorage', 'state.vscdb');
}

export function resolveCursorKvTable(db) {
  const tables = db.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('cursorDiskKV', 'ItemTable')`
  ).all().map((r) => r.name);
  if (tables.includes('cursorDiskKV')) return 'cursorDiskKV';
  if (tables.includes('ItemTable')) return 'ItemTable';
  return '';
}

export function parseCursorWorkspaceDb(filePath, stat, cfg) {
  const rawId = path.basename(path.dirname(filePath));
  let cwd = '';
  const wsJsonPath = path.join(path.dirname(filePath), 'workspace.json');
  try {
    if (fs.existsSync(wsJsonPath)) {
      const wsObj = JSON.parse(fs.readFileSync(wsJsonPath, 'utf8'));
      const rawFolder = wsObj?.folder || wsObj?.workspace || '';
      cwd = decodeFileUriToPath(String(rawFolder));
    }
  } catch {}

  const events = [];
  const warnings = [];
  let title = '';
  let startedAt = '';
  let updatedAt = '';
  let seq = 0;
  let turnCount = 0;
  const fallbackIso = toIsoTime(stat.mtimeMs);

  const pushBubbleEvent = (rawText, role, ts, eventType) => {
    const cleaned = redactSecrets(cleanInjectedNoise(String(rawText || ''))).trim();
    if (!cleaned) return;
    const eventTs = ts || fallbackIso;
    if (!startedAt || (eventTs && eventTs < startedAt)) startedAt = eventTs;
    updatedAt = maxIso(updatedAt, eventTs);
    seq += 1;
    if (role === 'user') turnCount += 1;
    if (!title && role === 'user') title = cleaned.replace(/\s+/g, ' ').slice(0, 120);
    events.push({
      seq,
      role,
      event_type: eventType,
      created_at: eventTs,
      content: clipText(cleaned, 12000),
      tool_names: '',
      files_touched: extractFileMentions(cleaned).join('\n'),
    });
  };

  // Throw on SQLite open/read failure (e.g. SQLITE_BUSY while Cursor is running) so syncAll
  // records errors++ and preserves previously indexed history instead of deleting it.
  let vscdb = null;
  let rows = [];
  try {
    vscdb = new DatabaseSync(filePath, { readOnly: true, timeout: 3000 });
    rows = vscdb.prepare(
      `SELECT key, value FROM ItemTable WHERE key IN ('aiService.prompts', 'composer.composerData')`
    ).all();
  } finally {
    try { vscdb?.close(); } catch {}
  }

  const composersMeta = [];
  for (const row of rows) {
    if (!row?.value) continue;
    let data;
    try { data = JSON.parse(String(row.value)); } catch { continue; }

    if (row.key === 'aiService.prompts' && Array.isArray(data)) {
      for (const item of data) {
        const rawText = typeof item === 'string' ? item : (item?.text || '');
        const ts = pickIsoTime(item?.timestamp, item?.createdAt) || fallbackIso;
        pushBubbleEvent(rawText, 'user', ts, 'aiService.prompts');
      }
    } else if (row.key === 'composer.composerData' && data && typeof data === 'object') {
      const list = Array.isArray(data.allComposers) ? data.allComposers : [];
      for (const comp of list) {
        if (comp && typeof comp === 'object') composersMeta.push(comp);
      }
    }
  }

  if (composersMeta.length > 0) {
    const globalDbPath = resolveCursorGlobalDbPath(filePath, cfg);
    const globalStat = safeLstat(globalDbPath);
    let globalDb = null;
    let getKvStmt = null;
    let rangeKvStmt = null;

    if (globalStat && globalStat.isFile() && globalStat.size > 0) {
      try {
        globalDb = new DatabaseSync(globalDbPath, { readOnly: true, timeout: 3000 });
        const kvTable = resolveCursorKvTable(globalDb);
        if (kvTable) {
          getKvStmt = globalDb.prepare(`SELECT value FROM "${kvTable}" WHERE key = ?`);
          rangeKvStmt = globalDb.prepare(
            `SELECT value FROM "${kvTable}" WHERE key >= ? AND key < ? ORDER BY key ASC LIMIT ${CURSOR_PREFIX_SCAN_LIMIT}`
          );
        }
      } catch (err) {
        try { globalDb?.close(); } catch {}
        throw err;
      }
    }

    try {
      for (const comp of composersMeta) {
        const compName = redactSecrets(String(comp.name || '')).trim();
        if (compName && !title) title = compName.replace(/\s+/g, ' ').slice(0, 120);
        const compTs = pickIsoTime(comp.lastUpdatedAt, comp.createdAt) || fallbackIso;
        const composerId = String(comp.composerId || comp.id || '').trim();

        let loadedFromGlobal = false;
        if (composerId && getKvStmt) {
          const cdRow = getKvStmt.get(`composerData:${composerId}`);
          if (cdRow?.value) {
            let cdObj = null;
            try { cdObj = JSON.parse(String(cdRow.value)); } catch {}
            if (cdObj && typeof cdObj === 'object') {
              const cdName = redactSecrets(String(cdObj.name || '')).trim();
              if (cdName && !title) title = cdName.replace(/\s+/g, ' ').slice(0, 120);
              const cdTs = pickIsoTime(cdObj.lastUpdatedAt, cdObj.createdAt) || compTs;

              const headers = Array.isArray(cdObj.fullConversationHeadersOnly) ? cdObj.fullConversationHeadersOnly : [];
              if (headers.length > 0) {
                const seqBefore = seq;
                for (const h of headers) {
                  const bid = String(h?.bubbleId || '').trim();
                  if (!bid) continue;
                  const bRow = getKvStmt.get(`bubbleId:${composerId}:${bid}`);
                  if (!bRow?.value) continue;
                  let bObj = null;
                  try { bObj = JSON.parse(String(bRow.value)); } catch { continue; }
                  if (!bObj || typeof bObj !== 'object') continue;
                  const bType = bObj.type !== undefined ? bObj.type : h.type;
                  const role = bType === 1 ? 'user' : 'assistant';
                  const ts = pickIsoTime(bObj.createdAt, bObj.timestamp) || cdTs;
                  pushBubbleEvent(bObj.text || '', role, ts, 'composer.bubble');
                }
                if (seq > seqBefore) loadedFromGlobal = true;
              } else if (Array.isArray(cdObj.conversation) && cdObj.conversation.length > 0) {
                const seqBefore = seq;
                for (const bubble of cdObj.conversation) {
                  if (!bubble || typeof bubble !== 'object') continue;
                  const role = bubble.type === 1 ? 'user' : 'assistant';
                  const ts = pickIsoTime(bubble.createdAt, bubble.timestamp) || cdTs;
                  pushBubbleEvent(bubble.text || '', role, ts, 'composer.conversation');
                }
                if (seq > seqBefore) loadedFromGlobal = true;
              }
            }
          }

          // Fallback: indexed key-prefix scan for bubbleId:<composerId>:* sorted chronologically
          // (UUID keys are not ordered by creation time)
          if (!loadedFromGlobal && rangeKvStmt) {
            const prefix = `bubbleId:${composerId}:`;
            const upper = `bubbleId:${composerId};`;
            const bRows = rangeKvStmt.all(prefix, upper);
            if (bRows.length === CURSOR_PREFIX_SCAN_LIMIT) {
              warnings.push(`cursor_bubble_scan_truncated:${composerId}`);
            }
            if (bRows.length > 0) {
              const parsedBubbles = [];
              for (let idx = 0; idx < bRows.length; idx++) {
                const bRow = bRows[idx];
                if (!bRow?.value) continue;
                let bObj = null;
                try { bObj = JSON.parse(String(bRow.value)); } catch { continue; }
                if (!bObj || typeof bObj !== 'object') continue;
                const isoTs = pickIsoTime(bObj.createdAt, bObj.timestamp);
                parsedBubbles.push({
                  idx,
                  hasTs: Boolean(isoTs),
                  tsMs: isoTs ? Date.parse(isoTs) : Infinity,
                  isoTs,
                  role: bObj.type === 1 ? 'user' : 'assistant',
                  text: bObj.text || '',
                });
              }
              parsedBubbles.sort((a, b) => {
                if (a.hasTs && b.hasTs && a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
                if (a.hasTs !== b.hasTs) return a.hasTs ? -1 : 1;
                return a.idx - b.idx;
              });
              const seqBefore = seq;
              for (const b of parsedBubbles) {
                pushBubbleEvent(b.text, b.role, b.isoTs || compTs, 'composer.bubble');
              }
              if (seq > seqBefore) loadedFromGlobal = true;
            }
          }
        }

        // Legacy fallback: inline conversation array inside workspace composer.composerData
        if (!loadedFromGlobal && Array.isArray(comp.conversation)) {
          for (const bubble of comp.conversation) {
            if (!bubble || typeof bubble !== 'object') continue;
            const role = bubble.type === 1 ? 'user' : 'assistant';
            const ts = pickIsoTime(bubble.createdAt, bubble.timestamp) || compTs;
            pushBubbleEvent(bubble.text || '', role, ts, 'composer.conversation');
          }
        }
      }
    } finally {
      try { globalDb?.close(); } catch {}
    }
  }

  return finalizeSession(
    'cursor', rawId, filePath, stat,
    { cwd, title, startedAt: startedAt || fallbackIso, updatedAt: updatedAt || fallbackIso, turnCount, events, lastSeq: seq },
    cfg,
    { byteOffset: stat.size, headHash: '', warnings }
  );
}

export function discoverCursorSources(cfg, sources, failedTools) {
  const cursorRoot = cfg.toolPaths.cursor?.sessionsDir;
  if (!cursorRoot || !fs.existsSync(cursorRoot)) {
    failedTools.add('cursor');
    return;
  }
  const globalDbPath = cfg.toolPaths.cursor?.globalStorageDb
    || path.resolve(cursorRoot, '..', 'globalStorage', 'state.vscdb');
  const globalCombined = sqliteCombinedStat(globalDbPath);
  const globalMtimeMs = globalCombined?.mtimeMs || 0;
  const globalSize = globalCombined?.size || 0;
  try {
    for (const d of fs.readdirSync(cursorRoot, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const dbFile = path.join(cursorRoot, d.name, 'state.vscdb');
      const wsCombined = sqliteCombinedStat(dbFile);
      if (wsCombined) {
        const effStat = {
          mtimeMs: Math.max(wsCombined.mtimeMs, globalMtimeMs),
          size: wsCombined.size + globalSize,
        };
        sources.push({
          tool: 'cursor',
          rawId: d.name,
          filePath: dbFile,
          sourceKey: normalizePathKey(dbFile),
          baseUid: `cursor:${d.name}`,
          stat: effStat,
          supportsTail: false,
          parser: parseCursorWorkspaceDb,
        });
      }
    }
  } catch {
    failedTools.add('cursor');
  }
}
