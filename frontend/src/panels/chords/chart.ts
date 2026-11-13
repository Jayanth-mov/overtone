/**
 * Chord chart model for the Chords & Lyrics panel (and ChordPro text).
 *
 * Built from the score (lyrics, melody syllables, sections, bars) and the
 * current arrangement (chords transposed, capo shapes for guitar):
 *   - sections become headings;
 *   - every lyric line becomes a row of tokens (words, split into syllables
 *     where the melody sings them on separate notes) with the chords placed
 *     above the syllable where they change;
 *   - bars without lyrics become chord-only rows of up to four bars.
 * Pure; the panel only renders it.
 */
import type { Bar, MelodyNote, Score } from '../../score/types';
import { buildTimeMap, type TimeMap } from '../../score/timemap';
import type { Arrangement, ArrChord, ChordDiagram } from '../../score/interpret';
import { isNoChord } from '../../score/interpret';

export interface ChartChord {
  tick: number;
  start_s: number;
  /** What the player reads: the capo shape on guitar, else the sounding symbol. */
  name: string;
  symbol: string;
}

export interface ChartToken {
  text: string;
  tick: number;
  chords: ChartChord[];
  /** The next token continues the same word (no space after this one). */
  join: boolean;
  /** A chord-only placeholder (the chord changes during a held note or a rest). */
  gap: boolean;
}

interface RowBase {
  key: string;
  startTick: number;
  endTick: number;
  start_s: number;
  end_s: number;
  /** Index of the first bar of the row. */
  bar: number;
  /**
   * Index into score.sections of the section the row belongs to (-1: none).
   * A lyric row belongs to the section holding most of its words, so a line
   * opening with a pickup sung before a section's first bar starts that section.
   */
  section: number;
}

export interface LyricRow extends RowBase {
  kind: 'lyrics';
  tokens: ChartToken[];
  /**
   * The chord still sounding from before the line when no chord change lands on
   * or before its first sung word; shown dimmed over that word, so every line
   * says which chord it starts in (null: a change opens the line, or N.C.).
   */
  carry: ChartChord | null;
}

export interface BarCell {
  bar: number;
  /** Bar number as shown to the user. */
  label: string;
  start_s: number;
  chords: ChartChord[];
  /** Chord still sounding from an earlier bar (shown dimmed), when none starts here. */
  carry: string | null;
}

export interface BarsRow extends RowBase {
  kind: 'bars';
  cells: BarCell[];
}

export type ChartRow = LyricRow | BarsRow;

export interface ChartSection {
  key: string;
  label: string;
  start_s: number;
  rows: ChartRow[];
}

export interface ChartChordInfo {
  name: string;
  symbol: string;
  pcs: number[];
  diagram: ChordDiagram | null;
}

export interface Chart {
  sections: ChartSection[];
  /** All rows in time order (for highlighting and seeking). */
  rows: ChartRow[];
  /** Each distinct chord once, in order of first appearance. */
  chords: ChartChordInfo[];
}

const BARS_PER_ROW = 4;

function letters(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

/** Split a written word into pieces matching sung syllables ("Running," + [run, ning] → ["Run", "ning,"]). */
export function splitWord(word: string, syllables: string[]): string[] | null {
  if (syllables.length < 2) return null;
  if (letters(syllables.join('')) !== letters(word)) return null;
  const pieces: string[] = [];
  let pos = 0;
  syllables.forEach((syl, i) => {
    const need = letters(syl).length;
    let taken = 0;
    let piece = '';
    while (pos < word.length && (taken < need || (i === syllables.length - 1 && pos < word.length))) {
      const ch = word[pos];
      piece += ch;
      if (/[\p{L}\p{N}]/u.test(ch)) taken++;
      pos++;
    }
    // Trailing punctuation stays with the last syllable that took letters.
    while (i < syllables.length - 1 && pos < word.length && !/[\p{L}\p{N}]/u.test(word[pos])) piece += word[pos++];
    pieces.push(piece);
  });
  return pieces.every((p) => p.length > 0) ? pieces : null;
}

function chordName(c: ArrChord, arr: Arrangement): string {
  return arr.settings.instrument === 'guitar' ? c.shape : c.symbol;
}

function barNumberLabel(bars: Bar[], i: number): string {
  const hasPickup = bars[0]?.pickup ?? false;
  return String(hasPickup ? bars[i].index : bars[i].index + 1);
}

function barIndexAtTick(bars: Bar[], tick: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (bars[mid].tick <= tick) lo = mid;
    else hi = mid - 1;
  }
  return Math.max(0, lo);
}

/** Index into `sections` of the section holding `bar` (-1: none). */
function sectionAtBar(sections: Score['sections'], bar: number): number {
  return sections.findIndex((s) => bar >= s.start_bar && bar < s.end_bar);
}

/**
 * The section a lyric line belongs to: the one holding most of its words, ties
 * going to the later one (the rule of the backend's ChordPro export), so
 * "There's | something ..." with "There's" sung as a pickup at the end of the
 * previous section opens the new section instead of closing the old one.
 */
export function lineSection(bars: Bar[], sections: Score['sections'], wordTicks: number[]): number {
  const counts = new Map<number, number>();
  let best = -1;
  let bestCount = 0;
  for (const tick of wordTicks) {
    const idx = sectionAtBar(sections, barIndexAtTick(bars, tick));
    const n = (counts.get(idx) ?? 0) + 1;
    counts.set(idx, n);
    // Words come in time order: the later section wins a tie.
    if (n >= bestCount) {
      best = idx;
      bestCount = n;
    }
  }
  return best;
}

interface LineSpan {
  words: { text: string; tick: number }[];
  firstTick: number;
  lastEndTick: number;
  firstBar: number;
  lastBar: number;
  section: number;
  spanStart: number;
  spanEnd: number;
}

function sungSyllables(melody: MelodyNote[], from: number, to: number): MelodyNote[] {
  return melody.filter((n) => n.tick >= from && n.tick < to && n.lyric && n.lyric !== '_');
}

export function buildChart(score: Score, arr: Arrangement, tm: TimeMap = buildTimeMap(score)): Chart {
  const bars = score.bars;
  const beat = tm.beatTicks;
  const end = bars.length ? bars[bars.length - 1].tick + bars[bars.length - 1].ticks : 0;
  // N.C. stays in the chart: it marks where the band stops.
  const chords: ChartChord[] = arr.chords.map((c) => ({
    tick: c.tick,
    start_s: c.start_s,
    name: isNoChord(c.symbol) ? 'N.C.' : chordName(c, arr),
    symbol: c.symbol,
  }));

  // ---- lyric lines and the ticks they own ----
  const lines: LineSpan[] = [];
  const sortedLines = score.lyrics
    .filter((l) => l.words.length > 0)
    .map((l) => ({ line: l, words: [...l.words].sort((a, b) => a.tick - b.tick) }))
    .sort((a, b) => a.words[0].tick - b.words[0].tick);
  for (const { line, words } of sortedLines) {
    const firstTick = words[0].tick;
    if (bars.length === 0 || firstTick >= end) continue;
    const lastEndTick = Math.max(firstTick + 1, Math.min(end, Math.round(tm.secondsToTick(Math.max(line.end_s, words[words.length - 1].end_s)))));
    lines.push({
      words: words.map((w) => ({ text: w.text, tick: w.tick })),
      firstTick,
      lastEndTick,
      firstBar: barIndexAtTick(bars, firstTick),
      lastBar: barIndexAtTick(bars, lastEndTick - 1),
      section: lineSection(bars, score.sections, words.map((w) => w.tick)),
      spanStart: 0,
      spanEnd: 0,
    });
  }
  lines.forEach((l, i) => {
    const prev = lines[i - 1];
    const next = lines[i + 1];
    l.spanStart = prev && prev.lastBar >= l.firstBar ? l.firstTick : bars[l.firstBar].tick;
    const barEnd = bars[l.lastBar].tick + bars[l.lastBar].ticks;
    l.spanEnd = next && next.firstBar <= l.lastBar ? next.firstTick : barEnd;
    if (prev && prev.spanEnd > l.spanStart) prev.spanEnd = l.spanStart;
  });

  // ---- rows ----
  const rows: ChartRow[] = [];
  const covered = new Set<number>();
  lines.forEach((l, li) => {
    for (let b = l.firstBar; b <= l.lastBar; b++) covered.add(b);
    const tokens: ChartToken[] = [];
    l.words.forEach((w, k) => {
      const nextTick = k + 1 < l.words.length ? l.words[k + 1].tick : l.spanEnd;
      const syl = sungSyllables(score.melody, w.tick, nextTick);
      const pieces = syl.length > 1 ? splitWord(w.text, syl.map((n) => n.lyric!.replace(/-$/, ''))) : null;
      if (pieces) {
        pieces.forEach((text, i) => tokens.push({ text, tick: syl[i].tick, chords: [], join: i < pieces.length - 1, gap: false }));
      } else {
        tokens.push({ text: w.text, tick: w.tick, chords: [], join: false, gap: false });
      }
    });
    placeChords(tokens, chords.filter((c) => c.tick >= l.spanStart && c.tick < l.spanEnd), beat);
    const firstSung = tokens.findIndex((t) => !t.gap);
    const opensWithChange = tokens.slice(0, firstSung + 1).some((t) => t.chords.length > 0);
    const sounding = opensWithChange ? undefined : [...chords].reverse().find((c) => c.tick < l.spanStart);
    rows.push({
      kind: 'lyrics',
      key: `l${li}`,
      startTick: l.spanStart,
      endTick: l.spanEnd,
      start_s: tm.tickToSeconds(l.spanStart),
      end_s: tm.tickToSeconds(l.spanEnd),
      bar: l.firstBar,
      section: l.section,
      tokens,
      carry: sounding && sounding.name !== 'N.C.' ? sounding : null,
    });
  });

  // ---- chord-only rows for bars without lyrics ----
  const sectionOf = (bar: number) => sectionAtBar(score.sections, bar);
  let run: number[] = [];
  const flush = () => {
    for (let i = 0; i < run.length; i += BARS_PER_ROW) {
      const chunk = run.slice(i, i + BARS_PER_ROW);
      const first = bars[chunk[0]];
      const last = bars[chunk[chunk.length - 1]];
      rows.push({
        kind: 'bars',
        key: `b${chunk[0]}`,
        startTick: first.tick,
        endTick: last.tick + last.ticks,
        start_s: tm.tickToSeconds(first.tick),
        end_s: tm.tickToSeconds(last.tick + last.ticks),
        bar: chunk[0],
        section: sectionOf(chunk[0]),
        cells: chunk.map((b) => barCell(bars, b, chords, tm)),
      });
    }
    run = [];
  };
  for (let b = 0; b < bars.length; b++) {
    const free = !covered.has(b);
    // A pickup bar with nothing in it is not worth a cell.
    const empty = bars[b].pickup && !chords.some((c) => c.tick >= bars[b].tick && c.tick < bars[b].tick + bars[b].ticks);
    if (free && !empty && (run.length === 0 || sectionOf(b) === sectionOf(run[run.length - 1]))) {
      run.push(b);
    } else {
      flush();
      if (free && !empty) run.push(b);
    }
  }
  flush();
  rows.sort((a, b) => a.startTick - b.startTick);
  // Rows end where the next one starts, so exactly one row is current at any time.
  rows.forEach((r, i) => {
    const next = rows[i + 1];
    if (next) r.end_s = Math.max(r.start_s, next.start_s);
  });

  // ---- sections ----
  // Rows are in time order; consecutive rows of one score section form a chart
  // section (a lyric row by the section holding most of its words, see
  // lineSection). Rows outside every section (before the first, after the last,
  // or in a gap) get a nameless section in their place, so the chart and `rows`
  // stay in time order (rowAt() relies on it).
  const sections: ChartSection[] = [];
  let open: { idx: number; section: ChartSection } | null = null;
  for (const r of rows) {
    const idx = r.section;
    if (!open || open.idx !== idx) {
      const s = idx >= 0 ? score.sections[idx] : null;
      const section: ChartSection = {
        key: `s${sections.length}`,
        label: s?.label ?? '',
        start_s: s ? Math.min(s.start_s, r.start_s) : r.start_s,
        rows: [],
      };
      sections.push(section);
      open = { idx, section };
    }
    open.section.rows.push(r);
  }

  // ---- distinct chords ----
  const seen = new Map<string, ChartChordInfo>();
  for (const c of arr.chords) {
    if (isNoChord(c.symbol)) continue;
    const name = chordName(c, arr);
    if (!seen.has(name)) seen.set(name, { name, symbol: c.symbol, pcs: c.pcs ?? [], diagram: c.diagram ?? null });
  }

  return { sections, rows: sections.flatMap((s) => s.rows), chords: [...seen.values()] };
}

/** Put each chord above the syllable where it changes (or in a gap token when it changes mid-note). */
function placeChords(tokens: ChartToken[], chords: ChartChord[], beat: number) {
  for (const c of chords) {
    let k = -1;
    while (k + 1 < tokens.length && tokens[k + 1].tick <= c.tick) k++;
    const next = tokens[k + 1];
    if (k < 0) {
      if (next && next.tick - c.tick <= beat && !next.gap) next.chords.push(c);
      else tokens.splice(0, 0, { text: '', tick: c.tick, chords: [c], join: false, gap: true });
      continue;
    }
    const dPrev = c.tick - tokens[k].tick;
    const dNext = next ? next.tick - c.tick : Infinity;
    if (next && dNext <= beat / 2 && dNext < dPrev) next.chords.push(c);
    else if (dPrev < beat || tokens[k].gap) tokens[k].chords.push(c);
    else if (tokens[k].join && next) {
      // Never split a word: the chord goes over the nearer of its two syllables.
      (dNext < dPrev ? next : tokens[k]).chords.push(c);
    } else {
      tokens.splice(k + 1, 0, { text: '', tick: c.tick, chords: [c], join: false, gap: true });
    }
  }
  for (const t of tokens) t.chords.sort((a, b) => a.tick - b.tick);
}

function barCell(bars: Bar[], b: number, chords: ChartChord[], tm: TimeMap): BarCell {
  const bar = bars[b];
  const inBar = chords.filter((c) => c.tick >= bar.tick && c.tick < bar.tick + bar.ticks);
  let carry: string | null = null;
  if (inBar.length === 0) {
    const sounding = [...chords].reverse().find((c) => c.tick < bar.tick);
    carry = sounding && sounding.name !== 'N.C.' ? sounding.name : null;
  }
  return { bar: b, label: barNumberLabel(bars, b), start_s: tm.tickToSeconds(bar.tick), chords: inBar, carry };
}

/**
 * Where to scroll the chart so the current row is comfortably in view (about
 * 30 % from the top), or null when it is already fully visible. All values are
 * in the scroll container's content coordinates (px).
 */
export function chartFollowTop(rowTop: number, rowHeight: number, scrollTop: number, viewHeight: number): number | null {
  const margin = 8;
  const visible = rowTop >= scrollTop + margin && rowTop + rowHeight <= scrollTop + viewHeight - margin;
  if (visible) return null;
  return Math.max(0, Math.round(rowTop - viewHeight * 0.3));
}

/** Index of the row that is current at `seconds` (-1 before the first row). */
export function rowAt(rows: ChartRow[], seconds: number): number {
  let lo = 0;
  let hi = rows.length - 1;
  if (hi < 0 || seconds < rows[0].start_s) return -1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (rows[mid].start_s <= seconds) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export interface ChordProMeta {
  title: string;
  artist?: string | null;
  key?: string | null;
  capo?: number | null;
  tempo?: number | null;
}

/** ChordPro text of the chart as shown (transposed, capo shapes on guitar). */
export function toChordPro(chart: Chart, meta: ChordProMeta): string {
  const out: string[] = [`{title: ${meta.title}}`];
  if (meta.artist) out.push(`{artist: ${meta.artist}}`);
  if (meta.key) out.push(`{key: ${meta.key}}`);
  if (meta.capo) out.push(`{capo: ${meta.capo}}`);
  if (meta.tempo) out.push(`{tempo: ${Math.round(meta.tempo)}}`);
  for (const s of chart.sections) {
    out.push('');
    const kind = /^chorus/i.test(s.label) ? 'chorus' : /^verse/i.test(s.label) ? 'verse' : /^bridge/i.test(s.label) ? 'bridge' : null;
    if (kind) out.push(`{start_of_${kind}: ${s.label}}`);
    else if (s.label) out.push(`{comment: ${s.label}}`);
    for (const r of s.rows) {
      if (r.kind === 'bars') {
        out.push(`| ${r.cells.map((c) => (c.chords.length ? c.chords.map((x) => x.name).join(' ') : '%')).join(' | ')} |`);
        continue;
      }
      let line = '';
      for (const t of r.tokens) {
        line += t.chords.map((c) => `[${c.name}]`).join('');
        line += t.text;
        if (!t.join) line += ' ';
      }
      out.push(line.trimEnd());
    }
    if (kind) out.push(`{end_of_${kind}}`);
  }
  return `${out.join('\n')}\n`;
}
