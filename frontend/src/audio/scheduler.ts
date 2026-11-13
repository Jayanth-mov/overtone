/**
 * What the lookahead scheduler plays, as pure functions of the timeline
 * (unit-tested in scheduler.test.ts). The engine calls these for each window
 * [from, to) of context time and turns the events into Web Audio nodes.
 *
 * - Metronome clicks fall on the beat grid (song seconds), mapped through each
 *   linear piece of the timeline, so they follow speed changes and loops.
 * - Guide notes are clipped at loop wraps and segment changes; notes already
 *   sounding where coverage (re)starts are re-triggered.
 * - Count-in clicks precede playback from a stopped state.
 */
import { pieceCtxAt, pieceSongAt, type Piece } from './clock';
import type { GuideNote } from './types';

export interface ClickEvent {
  /** Context time of the click. */
  time: number;
  accent: boolean;
}

export interface GuideEvent {
  /** Context times. */
  start: number;
  end: number;
  midi: number;
  /** Index of the note in the guide track (identifies a note that continues across a re-plan). */
  note: number;
}

/** First index i with arr[i] >= x (arr sorted ascending). */
export function lowerBound(arr: ArrayLike<number>, x: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Tolerance when matching beats to downbeats (both come from the same score, so they are normally identical). */
const DOWNBEAT_EPS = 1e-3;

export function isDownbeat(downbeats: ArrayLike<number>, t: number): boolean {
  const i = lowerBound(downbeats, t - DOWNBEAT_EPS);
  return i < downbeats.length && Math.abs(downbeats[i] - t) <= DOWNBEAT_EPS;
}

/** Sorted, finite, de-duplicated copy of a list of times. */
export function cleanTimes(times: readonly number[]): number[] {
  const out = times.filter((t) => Number.isFinite(t) && t >= 0).sort((a, b) => a - b);
  return out.filter((t, i) => i === 0 || t - out[i - 1] > 1e-6);
}

/**
 * Clicks for the beats that sound in the part of piece `p` inside [from, to).
 * Half-open windows: consecutive windows never schedule a beat twice nor miss one.
 */
export function clicksInPiece(
  p: Piece,
  from: number,
  to: number,
  beats: ArrayLike<number>,
  downbeats: ArrayLike<number>,
): ClickEvent[] {
  const t0 = Math.max(from, p.ctx0);
  const t1 = Math.min(to, p.ctx1);
  if (!(t0 < t1) || p.rate <= 0) return [];
  const s0 = t0 === p.ctx0 ? p.song0 : pieceSongAt(p, t0);
  const s1 = t1 === p.ctx1 ? p.song1 : pieceSongAt(p, t1);
  const out: ClickEvent[] = [];
  for (let i = lowerBound(beats, s0); i < beats.length && beats[i] < s1; i++) {
    out.push({ time: pieceCtxAt(p, beats[i]), accent: isDownbeat(downbeats, beats[i]) });
  }
  return out;
}

/** Guide notes sorted by start, with the longest note duration (for back-scanning). */
export interface GuideTrack {
  notes: GuideNote[];
  starts: number[];
  maxDur: number;
}

export function makeGuideTrack(notes: readonly GuideNote[]): GuideTrack {
  const clean = notes
    .filter((n) => Number.isFinite(n.start_s) && Number.isFinite(n.end_s) && n.end_s > n.start_s && Number.isFinite(n.midi))
    .map((n) => ({ start_s: n.start_s, end_s: n.end_s, midi: n.midi }))
    .sort((a, b) => a.start_s - b.start_s);
  return {
    notes: clean,
    starts: clean.map((n) => n.start_s),
    maxDur: clean.reduce((m, n) => Math.max(m, n.end_s - n.start_s), 0),
  };
}

/** Shortest guide note we bother to play (context seconds). */
const MIN_GUIDE_S = 0.02;

/**
 * Guide notes for the part of piece `p` inside [from, to): notes that start in
 * it, plus (when `retrigger` is set, i.e. `from` is where coverage restarted
 * after a seek/speed change/loop wrap) notes already sounding at `from`.
 * Note ends are clipped to the piece end (loop wrap, segment change, song end).
 */
export function guideInPiece(p: Piece, from: number, to: number, track: GuideTrack, retrigger: boolean): GuideEvent[] {
  const t0 = Math.max(from, p.ctx0);
  const t1 = Math.min(to, p.ctx1);
  if (!(t0 < t1) || p.rate <= 0 || track.notes.length === 0) return [];
  const s0 = t0 === p.ctx0 ? p.song0 : pieceSongAt(p, t0);
  const s1 = t1 === p.ctx1 ? p.song1 : pieceSongAt(p, t1);
  const out: GuideEvent[] = [];
  const push = (startCtx: number, i: number) => {
    const n = track.notes[i];
    const end = Math.min(pieceCtxAt(p, n.end_s), p.ctx1);
    if (end - startCtx >= MIN_GUIDE_S) out.push({ start: startCtx, end, midi: n.midi, note: i });
  };
  const first = lowerBound(track.starts, s0);
  if (retrigger || t0 === p.ctx0) {
    // Notes that started before s0 but are still sounding.
    for (let i = first - 1; i >= 0 && track.starts[i] >= s0 - track.maxDur - 1e-9; i--) {
      if (track.notes[i].end_s > s0 + 1e-9) push(t0, i);
    }
    out.reverse();
  }
  for (let i = first; i < track.notes.length && track.starts[i] < s1; i++) {
    push(pieceCtxAt(p, track.starts[i]), i);
  }
  return out;
}

// --------------------------------------------------------------------------- //
// Count-in
// --------------------------------------------------------------------------- //

export interface CountInOptions {
  /** Context time now. */
  now: number;
  /** Song position playback starts from. */
  startPos: number;
  speed: number;
  bars: number;
  beats: readonly number[];
  downbeats: readonly number[];
  /** Earliest time for the first click, relative to now (s). */
  clickLead: number;
  /** Earliest time the song itself may start, relative to now (s); e.g. the time-stretcher's latency. */
  minLead: number;
}

export interface CountInPlan {
  clicks: ClickEvent[];
  /** Context time at which the song starts playing from `startPos`. */
  songStart: number;
  /** Beat length used, in song seconds. */
  beatLength: number;
  beatsPerBar: number;
}

function median(xs: number[]): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Local beat length (song s) and meter around beat index i, with sane defaults (120 bpm, 4/4). */
export function localMeter(
  beats: readonly number[],
  downbeats: readonly number[],
  i: number,
): { beatLength: number; beatsPerBar: number; posInBar: number } {
  const diffs: number[] = [];
  for (let k = Math.max(1, i - 2); k <= Math.min(beats.length - 1, i + 3); k++) diffs.push(beats[k] - beats[k - 1]);
  let beatLength = median(diffs.filter((d) => d > 0.15 && d < 3));
  if (!Number.isFinite(beatLength)) beatLength = 0.5;

  // Beats per bar: count beats between consecutive downbeats near beat i.
  const counts: number[] = [];
  const di = lowerBound(downbeats, (beats[i] ?? 0) + DOWNBEAT_EPS);
  for (let k = Math.max(1, di - 3); k <= Math.min(downbeats.length - 1, di + 2); k++) {
    const n = lowerBound(beats, downbeats[k] - DOWNBEAT_EPS) - lowerBound(beats, downbeats[k - 1] - DOWNBEAT_EPS);
    if (n >= 1 && n <= 16) counts.push(n);
  }
  let beatsPerBar = Math.round(median(counts));
  if (!Number.isFinite(beatsPerBar) || beatsPerBar < 1) beatsPerBar = 4;

  // Position of beat i in its bar (0 = downbeat).
  let posInBar = 0;
  if (i < beats.length && downbeats.length > 0) {
    const prevDown = lowerBound(downbeats, beats[i] + DOWNBEAT_EPS) - 1;
    if (prevDown >= 0) {
      posInBar = (lowerBound(beats, beats[i] - DOWNBEAT_EPS) - lowerBound(beats, downbeats[prevDown] - DOWNBEAT_EPS)) % beatsPerBar;
    } else {
      // Pickup before the first downbeat: count backwards from it.
      const toFirst = lowerBound(beats, downbeats[0] - DOWNBEAT_EPS) - i;
      posInBar = (((beatsPerBar - toFirst) % beatsPerBar) + beatsPerBar) % beatsPerBar;
    }
  }
  return { beatLength, beatsPerBar, posInBar };
}

/**
 * Plan `bars` bars of count-in before playback from `startPos`. When the start
 * is within a beat of the next beat on the grid, the count-in is phase-aligned
 * so its clicks continue straight into the song's beats (accents keep the bar
 * structure). Otherwise (e.g. a free intro) the song starts one beat after the
 * last click.
 */
export function planCountIn(o: CountInOptions): CountInPlan {
  const beats = o.beats;
  const i = lowerBound(beats, o.startPos - 1e-6);
  const meter = localMeter(beats, o.downbeats, Math.min(i, Math.max(0, beats.length - 1)));
  const { beatLength, beatsPerBar } = meter;
  const n = Math.max(0, Math.round(o.bars)) * beatsPerBar;
  const ctxBeat = beatLength / o.speed;
  const clicks: ClickEvent[] = [];
  if (n === 0) return { clicks, songStart: o.now + o.minLead, beatLength, beatsPerBar };

  const d = i < beats.length ? beats[i] - o.startPos : Infinity;
  if (d < beatLength * 0.999) {
    // Aligned: click k (k = n..1) sits k beats before the song's next beat.
    const lag = d / o.speed;
    let nextBeat = o.now + o.clickLead + n * ctxBeat;
    if (nextBeat - lag < o.now + o.minLead) nextBeat = o.now + o.minLead + lag;
    for (let k = n; k >= 1; k--) {
      const pos = (((meter.posInBar - k) % beatsPerBar) + beatsPerBar) % beatsPerBar;
      clicks.push({ time: nextBeat - k * ctxBeat, accent: pos === 0 });
    }
    return { clicks, songStart: nextBeat - lag, beatLength, beatsPerBar };
  }
  let first = o.now + o.clickLead;
  if (first + n * ctxBeat < o.now + o.minLead) first = o.now + o.minLead - n * ctxBeat;
  for (let j = 0; j < n; j++) clicks.push({ time: first + j * ctxBeat, accent: j % beatsPerBar === 0 });
  return { clicks, songStart: first + n * ctxBeat, beatLength, beatsPerBar };
}
