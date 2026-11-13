/**
 * Transport clock math, independent of Web Audio (unit-tested in clock.test.ts).
 *
 * The engine describes playback as a TIMELINE: a list of segments, each saying
 * "from AudioContext time `ctx` on, the song is at `song` and advances `rate`
 * song-seconds per context-second, wrapping inside `loop`". Every transport
 * action (play, pause, seek, speed or loop change) commits a new segment at the
 * context time where it becomes audible; the audio graph is scheduled from the
 * same segments, so the clock and the sound cannot drift apart.
 *
 * `getTime()` = timeline.songAt(audible context time), where the audible time
 * is the context time currently coming out of the speakers (AudibleClock:
 * getOutputTimestamp, or currentTime minus base+output latency).
 */
import type { LoopRange } from './types';

/** Loops shorter than this are ignored (they would wrap faster than the crossfades). */
export const MIN_LOOP_S = 0.05;

export interface ClockSegment {
  /** Context time (s) from which this segment applies. */
  ctx: number;
  /** Song position (s) at `ctx`. */
  song: number;
  /** Song seconds per context second; 0 = holding still (stopped, paused, waiting to start). */
  rate: number;
  /** Loop region. It applies only when the segment starts before `loop.end` (see activeLoop). */
  loop: LoopRange | null;
  /** Song duration (s): the position never exceeds it. */
  end: number;
}

/**
 * The loop that is in force for a segment, or null.
 * Semantics (like most DAWs): playback starting before the loop end plays into
 * the loop and wraps from `end` back to `start`; playback starting after the
 * loop end plays on to the end of the song.
 */
export function activeLoop(seg: ClockSegment): LoopRange | null {
  const l = seg.loop;
  if (!l || seg.rate <= 0) return null;
  if (!(l.end - l.start >= MIN_LOOP_S)) return null;
  if (seg.song >= l.end) return null;
  return l;
}

/** Song position of a segment at context time `t` (t before the segment start returns its start). */
export function songAtSegment(seg: ClockSegment, t: number): number {
  if (seg.rate <= 0) return Math.min(seg.song, seg.end);
  const dt = t - seg.ctx;
  if (!(dt > 0)) return Math.min(seg.song, seg.end);
  let pos = seg.song + dt * seg.rate;
  const loop = activeLoop(seg);
  if (loop && pos >= loop.end) {
    const len = loop.end - loop.start;
    pos = loop.start + ((pos - loop.end) % len);
  }
  return Math.min(pos, seg.end);
}

/** Context time at which a segment reaches the end of the song (Infinity if it never does). */
export function segmentEndCtx(seg: ClockSegment): number {
  if (seg.rate <= 0 || activeLoop(seg)) return Infinity;
  return seg.ctx + Math.max(0, seg.end - seg.song) / seg.rate;
}

/**
 * A stretch of context time during which the song position is linear:
 * song(t) = song0 + (t - ctx0) * rate for ctx0 <= t < ctx1.
 * Pieces end at loop wraps, at the end of the song and at segment boundaries.
 */
export interface Piece {
  ctx0: number;
  ctx1: number;
  song0: number;
  /**
   * Exact song position at ctx1 (e.g. exactly loop.end at a wrap). Use it rather
   * than recomputing song0 + (ctx1 - ctx0) * rate, whose rounding could put a
   * beat that sits on the loop end into this piece as well as the next one.
   */
  song1: number;
  rate: number;
  /** ctx0 is a discontinuity: the start of a segment or a loop wrap. */
  fresh: boolean;
  /** Why the piece ends at ctx1. */
  endReason: 'wrap' | 'end' | 'segment';
}

export function pieceSongAt(p: Piece, t: number): number {
  return p.song0 + (t - p.ctx0) * p.rate;
}

/** Context time at which a piece reaches song position `s` (s must lie in the piece). */
export function pieceCtxAt(p: Piece, s: number): number {
  return p.ctx0 + (s - p.song0) / p.rate;
}

/**
 * The pieces of one segment that intersect [from, to). `segEnd` is where the
 * next segment begins (Infinity for the last one). Pieces keep their full
 * extent (ctx0..ctx1 may reach outside [from, to)); callers clip.
 */
export function segmentPieces(seg: ClockSegment, segEnd: number, from: number, to: number): Piece[] {
  const out: Piece[] = [];
  if (seg.rate <= 0) return out;
  const lo = Math.max(from, seg.ctx);
  const hi = Math.min(to, segEnd);
  if (!(lo < hi)) return out;
  const loop = activeLoop(seg);
  if (!loop) {
    const songEnd = seg.ctx + Math.max(0, seg.end - seg.song) / seg.rate;
    const ctx1 = Math.min(segEnd, songEnd);
    if (lo < ctx1) {
      const atSongEnd = songEnd <= segEnd;
      out.push({
        ctx0: seg.ctx,
        ctx1,
        song0: seg.song,
        song1: atSongEnd ? Math.max(seg.song, seg.end) : seg.song + (ctx1 - seg.ctx) * seg.rate,
        rate: seg.rate,
        fresh: true,
        endReason: atSongEnd ? 'end' : 'segment',
      });
    }
    return out;
  }
  const len = loop.end - loop.start;
  const period = len / seg.rate;
  const firstWrap = seg.ctx + (loop.end - seg.song) / seg.rate;
  // Piece 0 runs from the segment start to the first wrap; piece k >= 1 is the
  // k-th pass through the loop.
  let k = lo < firstWrap ? 0 : 1 + Math.floor((lo - firstWrap) / period);
  // Guard against float error putting `lo` exactly on a boundary.
  if (k > 0 && firstWrap + (k - 1) * period > lo) k -= 1;
  for (let guard = 0; guard < 100000; guard++, k++) {
    const ctx0 = k === 0 ? seg.ctx : firstWrap + (k - 1) * period;
    const naturalEnd = k === 0 ? firstWrap : firstWrap + k * period;
    if (ctx0 >= hi) break;
    const ctx1 = Math.min(naturalEnd, segEnd);
    if (ctx1 > lo) {
      const song0 = k === 0 ? seg.song : loop.start;
      const wraps = naturalEnd <= segEnd;
      out.push({
        ctx0,
        ctx1,
        song0,
        song1: wraps ? loop.end : Math.min(loop.end, song0 + (ctx1 - ctx0) * seg.rate),
        rate: seg.rate,
        fresh: true,
        endReason: wraps ? 'wrap' : 'segment',
      });
    }
    if (naturalEnd >= segEnd) break;
  }
  return out;
}

/**
 * Ordered list of segments. `commit` replaces everything from the new
 * segment's start onwards (later plans are superseded by newer decisions).
 */
export class Timeline<S extends ClockSegment = ClockSegment> {
  private segs: S[];

  constructor(initial: S) {
    this.segs = [initial];
  }

  get segments(): readonly S[] {
    return this.segs;
  }

  /** Forget everything and start from `seg`. */
  reset(seg: S): void {
    this.segs = [seg];
  }

  /** Index of the segment in effect at t (the last one starting at or before t; the first if t precedes all). */
  indexAt(t: number): number {
    const segs = this.segs;
    let lo = 0;
    let hi = segs.length - 1;
    if (t < segs[0].ctx) return 0;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segs[mid].ctx <= t) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  at(t: number): S {
    return this.segs[this.indexAt(t)];
  }

  last(): S {
    return this.segs[this.segs.length - 1];
  }

  /** Start of the segment after index i (Infinity for the last one). */
  nextStart(i: number): number {
    return i + 1 < this.segs.length ? this.segs[i + 1].ctx : Infinity;
  }

  songAt(t: number): number {
    return songAtSegment(this.at(t), t);
  }

  /** Add `seg`, dropping every segment that starts at or after it. */
  commit(seg: S): void {
    const segs = this.segs;
    while (segs.length > 0 && segs[segs.length - 1].ctx >= seg.ctx) segs.pop();
    segs.push(seg);
  }

  /** Drop segments that were superseded before context time t (keeps the one in effect at t). */
  prune(t: number): void {
    const i = this.indexAt(t);
    if (i > 0) this.segs.splice(0, i);
  }

  /** All pieces intersecting [from, to), across segments, with the segment each belongs to. */
  pieces(from: number, to: number): Array<Piece & { seg: S }> {
    const out: Array<Piece & { seg: S }> = [];
    if (!(from < to)) return out;
    for (let i = this.indexAt(from); i < this.segs.length; i++) {
      const seg = this.segs[i];
      if (seg.ctx >= to) break;
      for (const p of segmentPieces(seg, this.nextStart(i), from, to)) out.push({ ...p, seg });
    }
    return out;
  }

  /**
   * Context time at which playback reaches the end of the song, considering
   * the segment in effect at `from` and later ones (Infinity if it never does).
   */
  endCtx(from: number): number {
    for (let i = this.indexAt(from); i < this.segs.length; i++) {
      const e = segmentEndCtx(this.segs[i]);
      if (e < this.nextStart(i)) return Math.max(e, this.segs[i].ctx);
    }
    return Infinity;
  }
}

// --------------------------------------------------------------------------- //
// Audible context time
// --------------------------------------------------------------------------- //

/** The parts of an AudioContext the audible clock needs (fakeable in tests). */
export interface ContextTimeSource {
  readonly currentTime: number;
  readonly state?: string;
  readonly baseLatency?: number;
  readonly outputLatency?: number;
  getOutputTimestamp?(): { contextTime?: number; performanceTime?: number };
}

/** Largest extrapolation from the last output timestamp (guards against stalled devices). */
const MAX_EXTRAPOLATION_S = 0.1;

/**
 * Estimates the context time that is audible right now, i.e. corrected for
 * the output latency. Smooth (interpolated with performance.now between audio
 * callbacks), never ahead of what has been rendered, and never decreasing.
 */
export class AudibleClock {
  private lastValue = -Infinity;

  constructor(
    private readonly ctx: ContextTimeSource,
    private readonly perfNow: () => number = () => performance.now(),
  ) {}

  /** Base + output latency in seconds (0 when unknown). */
  latency(): number {
    const base = Number(this.ctx.baseLatency);
    const out = Number(this.ctx.outputLatency);
    return (Number.isFinite(base) && base > 0 ? base : 0) + (Number.isFinite(out) && out > 0 ? out : 0);
  }

  now(): number {
    const cur = this.ctx.currentTime;
    const lat = this.latency();
    let t = cur - lat;
    const ts = this.ctx.getOutputTimestamp?.();
    if (ts && Number.isFinite(ts.contextTime) && Number.isFinite(ts.performanceTime) && (ts.performanceTime ?? 0) > 0) {
      const running = this.ctx.state === undefined || this.ctx.state === 'running';
      const elapsed = running
        ? Math.min(Math.max(0, (this.perfNow() - (ts.performanceTime as number)) / 1000), MAX_EXTRAPOLATION_S)
        : 0;
      const est = (ts.contextTime as number) + elapsed;
      // Trust the timestamp unless it is implausibly far behind currentTime; never
      // report a position that has not been rendered yet.
      if (est >= cur - lat - 0.25) t = Math.min(est, cur);
    }
    if (t < this.lastValue) t = this.lastValue;
    this.lastValue = t;
    return t;
  }
}
