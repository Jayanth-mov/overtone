/**
 * Guitar chord scorer: judges each target chord from a stream of chroma frames
 * (microphone spectrum → pitch-class energy, already mapped to song time).
 *
 * A chord's window opens slightly before its start (players change early) and
 * closes at its end. It passes as soon as `consecutive` loud frames in a row
 * pass the chord check; it fails when its window closes without that. Chords
 * whose window closes without any loud frame fail as "not played".
 * Seeking back re-opens chords; seeking forward skips the ones jumped over.
 */
import { lastIndexAtOrBefore } from '../music';
import { checkChord, type ChordCheck, type ChordCheckOptions } from './chroma';

export interface ChordTarget {
  start: number;
  end: number;
  /** Sounding chord, e.g. "Bm". */
  symbol: string;
  /** What the player fingers (differs from `symbol` with a capo), e.g. "Am". */
  shape: string;
  /** Sounding pitch classes; empty for N.C. */
  pcs: number[];
  /** Pitch class of the chord root (must be heard), or null. */
  root: number | null;
  /**
   * The fingering the Sheet shows for this chord (high e string first, frets
   * counted from the capo), when the arrangement provides one.
   */
  diagram?: { frets: number[]; fingers: number[]; baseFret: number; barres: number[] } | null;
  /** False for N.C. or unparseable chords. */
  scored: boolean;
}

export interface ChromaFrame {
  /** Monotonic real time (s). */
  t: number;
  song: number;
  chroma: ArrayLike<number>;
  /** Input level of the analysis window, dBFS. */
  levelDb: number;
  speed: number;
  playing: boolean;
}

export type ChordStatus = 'pending' | 'pass' | 'fail' | 'skipped' | 'unscored';

export interface ChordState {
  status: ChordStatus;
  /** Any frame above the level gate inside the window. */
  heard: boolean;
  /** Best present-ratio seen (diagnostics). */
  bestRatio: number;
  /** Most recent check of a loud frame inside the window. */
  last: ChordCheck | null;
  /** Real-time ms from chord start to the first frame of the passing run (negative = early). */
  passMs: number | null;
  run: number;
  runStartSong: number;
}

export interface GuitarScorerOptions {
  /** Frames quieter than this (dBFS) are ignored. */
  gateDb?: number;
  /** Window opens this many real seconds before the chord. */
  earlySec?: number;
  /** Passing frames in a row needed for a pass. */
  consecutive?: number;
  check?: ChordCheckOptions;
}

export interface GuitarSummary {
  judged: number;
  passes: number;
  fails: number;
  accuracy: number | null;
}

const JUMP_SLACK = 0.35;
const BACK_SLACK = 0.1;

export class GuitarScorer {
  readonly chords: ChordState[];
  onChange: ((index: number, state: ChordState) => void) | null = null;

  private readonly gateDb: number;
  private readonly earlySec: number;
  private readonly consecutive: number;
  private readonly check: ChordCheckOptions;
  private last: { t: number; song: number } | null = null;
  private pausedSinceLast = false;
  private finalPtr = 0;
  /** False until the first playing frame: chords before it were never attempted. */
  private begun = false;
  /** Looped range the take is limited to, or null. */
  private range: { start: number; end: number } | null = null;

  constructor(
    readonly targets: readonly ChordTarget[],
    opts: GuitarScorerOptions = {},
  ) {
    this.gateDb = opts.gateDb ?? -50;
    this.earlySec = opts.earlySec ?? 0.15;
    this.consecutive = opts.consecutive ?? 2;
    this.check = opts.check ?? {};
    this.chords = targets.map(fresh);
  }

  /** Index of the chord sounding at `song` (ignoring the early margin), or -1. */
  chordAt(song: number): number {
    const i = lastIndexAtOrBefore(this.targets, song, (t) => t.start);
    return i >= 0 && song < this.targets[i].end ? i : -1;
  }

  push(f: ChromaFrame): void {
    if (!f.playing) {
      this.pausedSinceLast = true;
      return;
    }
    if (this.last) {
      const progressed = f.song - this.last.song;
      const expected = this.pausedSinceLast ? 0.1 : Math.max(0, f.t - this.last.t) * f.speed;
      if (progressed < -BACK_SLACK) this.jumpBack(f.song);
      else if (progressed > expected + JUMP_SLACK) this.jumpForward(this.last.song, f.song);
    }
    if (!this.begun) {
      this.begun = true;
      while (this.finalPtr < this.targets.length && this.targets[this.finalPtr].end <= f.song) {
        const st = this.chords[this.finalPtr];
        if (st.status === 'pending') {
          st.status = 'skipped';
          this.onChange?.(this.finalPtr, st);
        }
        this.finalPtr++;
      }
    }
    this.last = { t: f.t, song: f.song };
    this.pausedSinceLast = false;
    this.finalizeUntil(f.song);

    const early = this.earlySec * f.speed;
    const loud = f.levelDb >= this.gateDb;
    // Chords whose (early-extended) window contains this frame: at most the
    // current one and the next.
    const cur = lastIndexAtOrBefore(this.targets, f.song + early, (t) => t.start);
    for (let i = Math.max(0, cur - 1); i <= cur && i < this.targets.length; i++) {
      const t = this.targets[i];
      if (f.song < t.start - early || f.song >= t.end) continue;
      const st = this.chords[i];
      if (st.status !== 'pending') continue;
      if (!loud) {
        st.run = 0;
        continue;
      }
      st.heard = true;
      const res = checkChord(f.chroma, t.pcs, { ...this.check, root: t.root });
      st.last = res;
      st.bestRatio = Math.max(st.bestRatio, res.ratio);
      if (res.pass) {
        if (st.run === 0) st.runStartSong = f.song;
        st.run++;
        if (st.run >= this.consecutive) {
          st.status = 'pass';
          st.passMs = ((st.runStartSong - t.start) / f.speed) * 1000;
        }
      } else st.run = 0;
      this.onChange?.(i, st);
    }
  }

  /** Fail every pending chord whose window closed at or before `song`. */
  finalizeUntil(song: number): void {
    while (this.finalPtr < this.targets.length && this.targets[this.finalPtr].end <= song) {
      const st = this.chords[this.finalPtr];
      if (st.status === 'pending') {
        st.status = 'fail';
        this.onChange?.(this.finalPtr, st);
      }
      this.finalPtr++;
    }
  }

  /**
   * Only judge chords inside [start, end) (a looped section). The limit holds
   * for the rest of the take, also when the loop wraps.
   */
  restrictTo(start: number, end: number): void {
    this.range = { start, end };
    this.targets.forEach((t, i) => {
      if (!this.inRange(t) && this.chords[i].status === 'pending') {
        this.chords[i].status = 'skipped';
        this.onChange?.(i, this.chords[i]);
      }
    });
  }

  /**
   * The loop was switched off mid-take: chords starting at or after `from`
   * that were skipped for lying outside it can be judged again.
   */
  unrestrict(from: number): void {
    if (!this.range) return;
    this.range = null;
    this.targets.forEach((t, i) => {
      if (this.chords[i].status === 'skipped' && t.start >= from) {
        this.chords[i] = fresh(t);
        this.onChange?.(i, this.chords[i]);
        this.finalPtr = Math.min(this.finalPtr, i);
      }
    });
  }

  /** The looped range the take is limited to, if any. */
  get restriction(): { start: number; end: number } | null {
    return this.range;
  }

  reset(): void {
    this.last = null;
    this.pausedSinceLast = false;
    this.finalPtr = 0;
    this.begun = false;
    this.range = null;
    this.targets.forEach((t, i) => {
      this.chords[i] = fresh(t);
      this.onChange?.(i, this.chords[i]);
    });
  }

  summary(): GuitarSummary {
    let passes = 0;
    let fails = 0;
    for (const c of this.chords) {
      if (c.status === 'pass') passes++;
      else if (c.status === 'fail') fails++;
    }
    const judged = passes + fails;
    return { judged, passes, fails, accuracy: judged ? passes / judged : null };
  }

  private inRange(t: ChordTarget): boolean {
    const r = this.range;
    return !r || (t.end > r.start && t.start < r.end);
  }

  private jumpBack(song: number): void {
    // Re-open the chords from the new position on (inside the loop, if any).
    for (let i = 0; i < this.targets.length; i++) {
      const t = this.targets[i];
      if (t.end > song) {
        const st = fresh(t);
        if (st.status === 'pending' && !this.inRange(t)) st.status = 'skipped';
        this.chords[i] = st;
        this.onChange?.(i, st);
      }
    }
    let p = 0;
    while (p < this.targets.length && this.targets[p].end <= song) p++;
    this.finalPtr = p;
  }

  private jumpForward(from: number, to: number): void {
    for (let i = this.finalPtr; i < this.targets.length; i++) {
      const t = this.targets[i];
      if (t.start >= to) break;
      const st = this.chords[i];
      if (st.status !== 'pending') continue;
      if (t.end <= from) st.status = 'fail';
      else if (t.end <= to) st.status = 'skipped';
      else continue; // still sounding after the jump: it can be played
      this.onChange?.(i, st);
    }
  }
}

function fresh(t: ChordTarget): ChordState {
  return {
    status: t.scored ? 'pending' : 'unscored',
    heard: false,
    bestRatio: 0,
    last: null,
    passMs: null,
    run: 0,
    runStartSong: 0,
  };
}
