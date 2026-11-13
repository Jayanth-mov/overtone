/**
 * Maps input timestamps (microphone frames in AudioContext time, MIDI events in
 * performance time) to song seconds.
 *
 * The audio engine owns the clock: `engine.getTime()` is the song position the
 * listener is hearing *now*. Inputs arrive later than they happened (worklet
 * blocks, event dispatch), so we keep a short history of anchors
 * (performance.now(), AudioContext.currentTime, engine.getTime()) and read the
 * song position at any recent instant from it.
 *
 * Within a continuous stretch of playback, song time is a straight line with
 * slope = speed on both time axes. Each query takes the median intercept of the
 * nearby anchors of the stretch that contains the query, which removes the
 * quantisation jitter of `currentTime` (it only advances once per audio callback).
 * Seeks, loop wraps, play/pause and speed changes split stretches; a query is
 * never interpolated across such a break.
 *
 * Starting or resuming playback has a lead-in: the engine reports `playing`
 * at once, but the song position holds still until the first sound is audible
 * (≈ 70 ms direct, ≈ 230 ms through the time-stretcher). Those "hold" anchors
 * look continuous with the moving part that follows (each step is small), yet
 * their intercepts are off by up to the whole lead-in, so a fit over both reads
 * the song late right after every play/resume (piano wait mode resumes all the
 * time). Anchors whose song position did not advance since the previous anchor
 * are therefore left out of the fit whenever the stretch has moving anchors; a
 * stretch that is all hold reads as the held position.
 */

export interface ClockAnchor {
  /** performance.now() in ms. */
  perf: number;
  /** AudioContext.currentTime in seconds (NaN when there is no context). */
  ctx: number;
  /** engine.getTime() in song seconds. */
  song: number;
  playing: boolean;
  speed: number;
}

export interface ClockReading {
  song: number;
  playing: boolean;
  speed: number;
}

export interface ClockSource {
  perfNow(): number;
  contextTime(): number | null;
  songTime(): number;
  isPlaying(): boolean;
  speed(): number;
}

type Axis = 'perf' | 'ctx';

/** Max mismatch (s) between song progress and speed × elapsed time inside one continuous stretch. */
const CONTINUITY_TOLERANCE = 0.06;
/** Anchors further than this (s, on the query axis) from the query are ignored for the fit. */
const FIT_RADIUS = 1.5;

export class SongClock {
  private anchors: ClockAnchor[] = [];

  constructor(
    private readonly source: ClockSource,
    private readonly capacity = 240,
  ) {}

  /** Record the current (perf, ctx, song) triple. Call often (every frame, every input block). */
  sample(): ClockAnchor {
    const ctx = this.source.contextTime();
    const a: ClockAnchor = {
      perf: this.source.perfNow(),
      ctx: ctx == null ? Number.NaN : ctx,
      song: this.source.songTime(),
      playing: this.source.isPlaying(),
      speed: this.source.speed(),
    };
    this.push(a);
    return a;
  }

  /** Add an anchor directly (tests, or a source that batches readings). */
  push(a: ClockAnchor): void {
    const last = this.anchors[this.anchors.length - 1];
    // Anchors must be ordered in performance time; drop exact duplicates.
    if (last && a.perf < last.perf) return;
    if (last && a.perf === last.perf && a.song === last.song && a.ctx === last.ctx) return;
    this.anchors.push(a);
    if (this.anchors.length > this.capacity) this.anchors.splice(0, this.anchors.length - this.capacity);
  }

  latest(): ClockAnchor | null {
    return this.anchors[this.anchors.length - 1] ?? null;
  }

  clear(): void {
    this.anchors = [];
  }

  get size(): number {
    return this.anchors.length;
  }

  /** Song position that was heard at performance time `perfMs`. */
  atPerf(perfMs: number): ClockReading {
    return this.query('perf', perfMs / 1000);
  }

  /** Song position that was heard when the AudioContext clock read `ctxSec`. */
  atContext(ctxSec: number): ClockReading {
    return this.query('ctx', ctxSec);
  }

  private query(axis: Axis, q: number): ClockReading {
    if (this.anchors.length === 0) this.sample();
    const list = axis === 'ctx' ? this.anchors.filter((a) => Number.isFinite(a.ctx)) : this.anchors;
    if (list.length === 0) {
      const a = this.anchors[this.anchors.length - 1];
      return { song: a.song, playing: a.playing, speed: a.speed };
    }
    const x = (a: ClockAnchor) => (axis === 'perf' ? a.perf / 1000 : a.ctx);

    // Last anchor at or before q (anchors are ordered on both axes, ctx can repeat).
    let i = -1;
    for (let lo = 0, hi = list.length - 1; lo <= hi; ) {
      const mid = (lo + hi) >> 1;
      if (x(list[mid]) <= q) {
        i = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }

    let from: number;
    let to: number;
    if (i < 0) {
      // Before the history: use the first stretch.
      [from, to] = this.stretchAround(list, 0, x);
    } else if (i < list.length - 1 && continuous(list[i], list[i + 1], x)) {
      [from, to] = this.stretchAround(list, i, x);
    } else {
      // Either the newest anchor, or a break right after i: the state at q is
      // the stretch that ends at i (a seek after i happened at an unknown moment).
      [from] = this.stretchAround(list, i, x);
      to = i;
    }

    const ref = list[Math.max(0, i)];
    let slope = ref.playing ? ref.speed : 0;
    const moving: number[] = [];
    const all: number[] = [];
    let anyMoving = false;
    for (let k = from; k <= to; k++) {
      // Moving = the song position advanced since the previous anchor of this stretch.
      const advanced = k > from && list[k].song !== list[k - 1].song;
      if (advanced) anyMoving = true;
      const xk = x(list[k]);
      if (Math.abs(xk - q) > FIT_RADIUS) continue;
      const c = list[k].song - slope * xk;
      all.push(c);
      if (advanced) moving.push(c);
    }
    let intercepts = slope > 0 && moving.length > 0 ? moving : all;
    if (slope > 0 && !anyMoving && to > from) {
      // Playing, but the position has not moved at all yet: the lead-in hold.
      slope = 0;
      intercepts = [ref.song];
    }
    if (intercepts.length === 0) intercepts.push(ref.song - slope * x(ref));
    intercepts.sort((a, b) => a - b);
    const mid = intercepts.length >> 1;
    const c = intercepts.length % 2 ? intercepts[mid] : (intercepts[mid - 1] + intercepts[mid]) / 2;
    return { song: c + slope * q, playing: ref.playing, speed: ref.speed };
  }

  /** Inclusive index range of the continuous stretch containing index k. */
  private stretchAround(list: ClockAnchor[], k: number, x: (a: ClockAnchor) => number): [number, number] {
    let from = k;
    while (from > 0 && continuous(list[from - 1], list[from], x)) from--;
    let to = k;
    while (to < list.length - 1 && continuous(list[to], list[to + 1], x)) to++;
    return [from, to];
  }
}

function continuous(a: ClockAnchor, b: ClockAnchor, x: (a: ClockAnchor) => number): boolean {
  if (a.playing !== b.playing || a.speed !== b.speed) return false;
  const ds = b.song - a.song;
  if (!a.playing) return Math.abs(ds) <= 0.002;
  const dx = x(b) - x(a);
  return Math.abs(ds - a.speed * dx) <= CONTINUITY_TOLERANCE;
}
