// 1–2 code point (short-term) substring search index.
// Emits unique unigram + bigram tokens built only from Unicode letters/digits so a standard
// FTS5 unicode61 tokenizer can index them compactly. Terms containing punctuation, whitespace,
// symbols or combining marks stay on the bounded legacy scan to preserve literal substring semantics.

export const SHORT_INDEX_VERSION = '1';

const WORD_CHAR_RE = /^[\p{L}\p{N}]$/u;

export function buildShortTokens(...texts) {
  const seen = new Set();
  for (const text of texts) {
    if (!text) continue;
    const cps = [...String(text).toLowerCase()];
    for (let i = 0; i < cps.length; i++) {
      const a = cps[i];
      if (!WORD_CHAR_RE.test(a)) continue;
      seen.add(a);
      const b = cps[i + 1];
      if (b !== undefined && WORD_CHAR_RE.test(b)) seen.add(a + b);
    }
  }
  return seen.size ? [...seen].join(' ') : '';
}

// Returns the FTS token for a query term shorter than 3 code points, or null when the term
// cannot be represented in the index (caller must fall back to the legacy scan).
export function shortTermToken(term) {
  const cps = [...String(term || '').toLowerCase()];
  if (cps.length < 1 || cps.length > 2) return null;
  if (!cps.every((c) => WORD_CHAR_RE.test(c))) return null;
  return cps.join('');
}
