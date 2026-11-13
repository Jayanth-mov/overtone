/**
 * Fuzzy matching for the command palette.
 *
 * A query is split into whitespace-separated tokens; every token must match
 * (as an in-order subsequence) the command title, its category or one of its
 * keywords. Matches score higher at word starts, in consecutive runs and near
 * the start of the text, so "exp mid" finds "Export MIDI" and "kbs" finds
 * "Keyboard Shortcuts".
 */

export interface FuzzyMatch {
  score: number;
  /** Matched character positions in the text (ascending). */
  indices: number[];
}

const NEG = -1e9;
const BASE = 1;
const WORD_START_BONUS = 1.6;
const CONSECUTIVE_BONUS = 1.8; // > WORD_START_BONUS: a run beats letters scattered over word starts
const PREFIX_BONUS = 1.2;
const LEADING_PENALTY = 0.06; // per character skipped before the first match (capped)
const GAP_PENALTY = 0.08; // per character skipped between matches

const SEPARATORS = new Set([' ', '-', '_', '/', '.', ':', '(', ')', '&', '·', ',', '+', '|', '…']);

function wordStarts(text: string): boolean[] {
  const out = new Array<boolean>(text.length);
  for (let i = 0; i < text.length; i++) {
    if (i === 0) {
      out[i] = true;
      continue;
    }
    const prev = text[i - 1];
    const c = text[i];
    const camel = prev === prev.toLowerCase() && prev !== prev.toUpperCase() && c !== c.toLowerCase();
    const digitStart = /\d/.test(c) && !/\d/.test(prev);
    out[i] = SEPARATORS.has(prev) || camel || digitStart;
  }
  return out;
}

/** Match one token (no whitespace) against `text`. Returns null when it does not match. */
export function matchToken(token: string, text: string): FuzzyMatch | null {
  const q = token.toLowerCase();
  const t = text.toLowerCase();
  const m = q.length;
  const n = t.length;
  if (m === 0) return { score: 0, indices: [] };
  if (m > n) return null;

  // Cheap rejection: is q a subsequence of t at all?
  let k = 0;
  for (let i = 0; i < n && k < m; i++) if (t[i] === q[k]) k++;
  if (k < m) return null;

  const ws = wordStarts(text);
  // rows[i][j]: best score with q[0..i] matched and q[i] at t[j].
  const rows: Float64Array[] = [];
  const backs: Int32Array[] = [];
  for (let i = 0; i < m; i++) {
    const row = new Float64Array(n).fill(NEG);
    const back = new Int32Array(n).fill(-1);
    const prev = i > 0 ? rows[i - 1] : null;
    // runBest tracks max over k <= j-2 of prev[k] + GAP*k, so that
    // prev[k] - GAP*(j-1-k) = runBest - GAP*(j-1) for a gapped predecessor.
    let runBest = NEG;
    let runIdx = -1;
    for (let j = 0; j < n; j++) {
      if (prev && j >= 2) {
        const k2 = j - 2;
        if (prev[k2] > NEG) {
          const v = prev[k2] + GAP_PENALTY * k2;
          if (v > runBest) {
            runBest = v;
            runIdx = k2;
          }
        }
      }
      if (t[j] !== q[i]) continue;
      const charScore = BASE + (ws[j] ? WORD_START_BONUS : 0);
      if (!prev) {
        row[j] = charScore - LEADING_PENALTY * Math.min(j, 8) + (j === 0 ? PREFIX_BONUS : 0);
        continue;
      }
      let best = NEG;
      let bi = -1;
      if (j >= 1 && prev[j - 1] > NEG) {
        best = prev[j - 1] + CONSECUTIVE_BONUS;
        bi = j - 1;
      }
      if (runIdx >= 0) {
        const v = runBest - GAP_PENALTY * (j - 1);
        if (v > best) {
          best = v;
          bi = runIdx;
        }
      }
      if (bi >= 0) {
        row[j] = best + charScore;
        back[j] = bi;
      }
    }
    rows.push(row);
    backs.push(back);
  }

  const last = rows[m - 1];
  let bestJ = -1;
  let bestScore = NEG;
  for (let j = 0; j < n; j++) {
    if (last[j] > bestScore) {
      bestScore = last[j];
      bestJ = j;
    }
  }
  if (bestJ < 0) return null;
  const indices = new Array<number>(m);
  let j = bestJ;
  for (let i = m - 1; i >= 0; i--) {
    indices[i] = j;
    j = backs[i][j];
  }
  return { score: bestScore, indices };
}

export interface Searchable {
  /** Primary text; match positions are reported for it. */
  title: string;
  /** Secondary texts (category, keywords) that can satisfy a token at a discount. */
  extra?: string[];
}

export interface SearchMatch {
  score: number;
  titleIndices: number[];
}

/** Match a whole query (all tokens must match). Empty query matches everything with score 0. */
export function matchQuery(query: string, item: Searchable): SearchMatch | null {
  const tokens = query.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { score: 0, titleIndices: [] };
  let total = 0;
  const indices = new Set<number>();
  for (const token of tokens) {
    const inTitle = matchToken(token, item.title);
    let best = inTitle ? inTitle.score : NEG;
    let fromTitle = !!inTitle;
    for (const extra of item.extra ?? []) {
      const m = matchToken(token, extra);
      if (m && m.score * 0.7 > best) {
        best = m.score * 0.7;
        fromTitle = false;
      }
    }
    if (best <= NEG) return null;
    total += best;
    if (fromTitle && inTitle) inTitle.indices.forEach((i) => indices.add(i));
  }
  const q = query.trim().toLowerCase();
  const title = item.title.toLowerCase();
  if (title.startsWith(q)) total += 3;
  else if (title.includes(q)) total += 1.5;
  // Prefer shorter titles among similar matches.
  total -= item.title.length * 0.01;
  return { score: total, titleIndices: [...indices].sort((a, b) => a - b) };
}

/**
 * Rank items for a query: best score first; ties go to recently used items,
 * then alphabetical. With an empty query, recently used items come first and
 * the rest keep their given order.
 */
export function rankItems<T>(
  query: string,
  items: T[],
  toSearchable: (item: T) => Searchable,
  recentRank: (item: T) => number = () => -1,
): { item: T; match: SearchMatch }[] {
  const out: { item: T; match: SearchMatch; recent: number; index: number; title: string }[] = [];
  items.forEach((item, index) => {
    const s = toSearchable(item);
    const match = matchQuery(query, s);
    if (match) out.push({ item, match, recent: recentRank(item), index, title: s.title });
  });
  const empty = query.trim() === '';
  out.sort((a, b) => {
    if (!empty && b.match.score !== a.match.score) return b.match.score - a.match.score;
    const ar = a.recent < 0 ? Infinity : a.recent;
    const br = b.recent < 0 ? Infinity : b.recent;
    if (ar !== br) return ar - br;
    if (empty) return a.index - b.index;
    return a.title.localeCompare(b.title);
  });
  return out.map(({ item, match }) => ({ item, match }));
}
