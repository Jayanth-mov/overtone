/**
 * Score-derived data the Editor draws: beat grid, section / chord / lyric spans
 * in song seconds, and the musical clock (tempo map). Computed once per Score
 * object (WeakMap), so every canvas and pointer handler shares the same arrays.
 */
import type { Bar, Score } from '../score/types';
import { musicalClock, type MusicalClock } from '../shell/timefmt';

export interface Span {
  start: number;
  end: number;
}

export interface SectionSpan extends Span {
  label: string;
}

export interface ChordSpan extends Span {
  /** Display symbol ("Am7", "G/B"). */
  label: string;
  /** Shorter fallback when the full symbol does not fit ("Am"). */
  simple: string;
  confidence: number;
  /** "No chord" (N.C.). */
  none: boolean;
}

export interface WordSpan extends Span {
  text: string;
  confidence: number;
  /** Index of the lyric line the word belongs to. */
  line: number;
}

export interface BeatGrid {
  /** Beat times in seconds, ascending. */
  times: Float64Array;
  /** 1 where the beat is a bar's downbeat. */
  downbeat: Uint8Array;
  /** Ordinal (0-based) of the bar each beat belongs to; used to thin out bar lines when zoomed out. */
  bar: Int32Array;
}

export interface EditorScoreData {
  bars: Bar[];
  /**
   * Tempo map + bar numbering shared with the rest of the app (shell/timefmt),
   * so the bars:beats timecode reads exactly like the Selection/View panel.
   * Null when the score has no bars yet.
   */
  clock: MusicalClock | null;
  grid: BeatGrid;
  sections: SectionSpan[];
  chords: ChordSpan[];
  words: WordSpan[];
  lines: (Span & { text: string })[];
}

const cache = new WeakMap<Score, EditorScoreData>();

function finite(n: number): boolean {
  return typeof n === 'number' && Number.isFinite(n);
}

/** Keep spans with sane times, sorted by start. */
function cleanSpans<T extends Span>(spans: T[]): T[] {
  return spans.filter((s) => finite(s.start) && finite(s.end) && s.end > s.start).sort((a, b) => a.start - b.start);
}

export function buildBeatGrid(bars: Bar[]): BeatGrid {
  const times: number[] = [];
  const down: number[] = [];
  const barNo: number[] = [];
  bars.forEach((bar, b) => {
    (bar.beats_s ?? []).forEach((t, i) => {
      if (!finite(t)) return;
      // Keep the list strictly ascending even if the score has glitches.
      if (times.length && t <= times[times.length - 1]) return;
      times.push(t);
      down.push(i === 0 && !bar.pickup ? 1 : 0);
      barNo.push(b);
    });
  });
  return { times: Float64Array.from(times), downbeat: Uint8Array.from(down), bar: Int32Array.from(barNo) };
}

export function editorScoreData(score: Score | null | undefined): EditorScoreData | null {
  if (!score) return null;
  const hit = cache.get(score);
  if (hit) return hit;
  const bars = Array.isArray(score.bars) ? score.bars : [];
  let clock: MusicalClock | null = null;
  try {
    clock = bars.length ? musicalClock(score) : null;
  } catch {
    clock = null;
  }
  const lines: EditorScoreData['lines'] = [];
  const words: WordSpan[] = [];
  (score.lyrics ?? []).forEach((line, li) => {
    lines.push({ start: line.start_s, end: line.end_s, text: line.text });
    for (const w of line.words ?? []) {
      const text = (w.text ?? '').trim();
      if (!text) continue;
      words.push({ start: w.start_s, end: Math.max(w.end_s, w.start_s + 0.05), text, confidence: w.confidence, line: li });
    }
  });
  const data: EditorScoreData = {
    bars,
    clock,
    grid: buildBeatGrid(bars),
    sections: cleanSpans(
      (score.sections ?? []).map((s) => ({ start: s.start_s, end: s.end_s, label: s.label || '—' })),
    ),
    chords: cleanSpans(
      (score.chords ?? []).map((c) => {
        const none = !c.root || c.symbol === 'N.C.' || c.symbol === 'N';
        return {
          start: c.start_s,
          end: c.end_s,
          label: none ? 'N.C.' : c.symbol,
          simple: none ? 'N.C.' : c.simple || c.symbol,
          confidence: c.confidence,
          none,
        };
      }),
    ),
    words: cleanSpans(words),
    lines: cleanSpans(lines),
  };
  cache.set(score, data);
  return data;
}

/** Index of the first span whose end is after `t` (spans sorted by start, non-overlapping). */
export function firstEndingAfter(spans: Span[], t: number): number {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].end <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Index of the last span starting at or before `t`, or -1. */
export function lastStartingAtOrBefore(spans: Span[], t: number): number {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].start <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** Index of the span containing `t` (start <= t < end), or -1. */
export function spanAt(spans: Span[], t: number): number {
  const i = lastStartingAtOrBefore(spans, t);
  return i >= 0 && t < spans[i].end ? i : -1;
}

/** [first, last) indices of spans that intersect [start, end]. */
export function spansInView(spans: Span[], start: number, end: number): [number, number] {
  const i0 = firstEndingAfter(spans, start);
  let i1 = i0;
  while (i1 < spans.length && spans[i1].start <= end) i1++;
  return [i0, i1];
}

/** First index in an ascending Float64Array with value >= t. */
export function lowerBound(times: ArrayLike<number>, t: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The bar containing `t` as a span, or null outside the score. */
export function barSpanAt(bars: Bar[], t: number): Span | null {
  if (!bars.length || t < bars[0].start_s || t >= bars[bars.length - 1].end_s) return null;
  let lo = 0;
  let hi = bars.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (bars[mid].start_s <= t) lo = mid;
    else hi = mid - 1;
  }
  return { start: bars[lo].start_s, end: bars[lo].end_s };
}
