/**
 * Singing scorer: turns a stream of detected pitch frames (already mapped to
 * song time) into hit/miss judgments for the target melody notes.
 *
 * Rules (docs/spec.md §9, research brief §4):
 * - Deviation is octave-folded: singing an octave below the melody, or the
 *   pitch tracker jumping an octave, is not an error.
 * - Each frame's deviation is averaged over ±`smoothSec` of real time within the
 *   same note before it is compared with the tolerance. That measures the
 *   centre of a vibrato (what listeners hear as the pitch) instead of its peaks,
 *   so vibrato does not cost points even at the strict setting.
 * - A note is hit as soon as at least `hitFraction` (~40 %) of its duration has
 *   been sung within tolerance; it is missed when it ends without that.
 * - Seeking or looping backwards re-opens the notes after the new position;
 *   jumping forwards skips (does not judge) the notes jumped over.
 * - A note that is already under way when judging starts (the take begins, a
 *   seek lands in it, a loop wraps into it) is judged only when at least
 *   `MIN_ATTEMPTABLE` of it is still ahead; otherwise it is skipped, so
 *   nobody is marked wrong for a note they never had a fair chance at.
 * - Onset timing (for the results histogram) is the first moment the note was
 *   sung in tune. Reaching the note's pitch up to `earlySec` before it starts,
 *   and staying on it into the note, counts as an early entry (negative ms).
 */
import { foldCents, hzToMidi, lastIndexAtOrBefore, pitchClass } from '../music';

export type Tolerance = 'easy' | 'normal' | 'strict';

export const TOLERANCE_CENTS: Record<Tolerance, number> = { easy: 100, normal: 50, strict: 25 };

/** Fraction of a note's duration that must be in tolerance for a hit. */
export const DEFAULT_HIT_FRACTION = 0.4;

/** A note already under way when judging (re)starts is judged only if this share of it is still ahead. */
export const MIN_ATTEMPTABLE = 0.75;

export interface SingTarget {
  /** Song seconds (as performed in the recording). */
  start: number;
  end: number;
  /** Target pitch (sounding, after transposition). */
  midi: number;
  lyric: string | null;
  /** False for low-confidence transcriptions: shown, never judged. */
  scored: boolean;
}

export interface SungFrame {
  /** Monotonic real time of the frame in seconds (AudioContext time of the analysis window centre). */
  t: number;
  /** Song position the singer was hearing when the frame was sung. */
  song: number;
  /** Detected fundamental in Hz; 0 (or NaN) when unvoiced. */
  hz: number;
  speed: number;
  playing: boolean;
}

export type SingStatus = 'pending' | 'hit' | 'miss' | 'skipped' | 'unscored';

export interface SingNoteState {
  status: SingStatus;
  /** Song seconds of the note sung within tolerance. */
  inTolerance: number;
  /** Song seconds of the note with a detected pitch. */
  voiced: number;
  /**
   * Duration-weighted sums of the smoothed, folded deviation over voiced frames
   * (`centsSum` on one branch around its running mean; see meanDeviationCents).
   */
  centsSum: number;
  absCentsSum: number;
  centsWeight: number;
  /**
   * Real-time ms from the note start to the first moment it was sung in tune:
   * negative for an early entry (on the note's pitch before it started), positive when late.
   */
  onsetMs: number | null;
}

export interface SingScorerOptions {
  toleranceCents: number;
  hitFraction?: number;
  /** Half-width of the deviation smoothing window, real seconds. */
  smoothSec?: number;
  /** Real seconds between pitch frames. */
  hopSec?: number;
  /** How early (real seconds) reaching the next note's pitch counts as an early entry. */
  earlySec?: number;
}

export interface SingSummary {
  judged: number;
  hits: number;
  misses: number;
  accuracy: number | null;
  /** Mean absolute deviation (cents) over the voiced parts of hit notes. */
  meanAbsCents: number | null;
}

interface QueuedFrame extends SungFrame {
  /** Folded deviation from the target the frame falls in (NaN if none/unvoiced). */
  dev: number;
  target: number;
  /** The next target, when it starts within the early-entry window after this frame (else -1). */
  early: number;
  /** Folded deviation from that next target (NaN if none/unvoiced). */
  earlyDev: number;
}

/** Forward jumps larger than expected progress by this much (song s) are treated as seeks. */
const JUMP_SLACK = 0.25;
/** Backward movement beyond this (song s) is a seek or loop wrap. */
const BACK_SLACK = 0.05;

export class SingScorer {
  readonly notes: SingNoteState[];
  /** Called whenever a note's status changes. */
  onChange: ((index: number, state: SingNoteState) => void) | null = null;

  private tolerance: number;
  private readonly hitFraction: number;
  private readonly smoothSec: number;
  private readonly hopSec: number;
  private readonly earlySec: number;
  private queue: QueuedFrame[] = [];
  /** Index in `queue` of the next frame to process. */
  private cursor = 0;
  private last: { t: number; song: number } | null = null;
  private pausedSinceLast = false;
  /** Every target before this index has been finalised by time. */
  private finalPtr = 0;
  private lastSong = Number.NEGATIVE_INFINITY;
  /** False until the first playing frame: notes before it were never attempted. */
  private begun = false;
  /** Looped range the take is limited to, or null. */
  private range: { start: number; end: number } | null = null;
  /** An unbroken run of in-tune frames on the pitch of the upcoming note, started before that note. */
  private earlyRun: { target: number; song: number } | null = null;

  constructor(
    readonly targets: readonly SingTarget[],
    opts: SingScorerOptions,
  ) {
    this.tolerance = opts.toleranceCents;
    this.hitFraction = opts.hitFraction ?? DEFAULT_HIT_FRACTION;
    this.smoothSec = opts.smoothSec ?? 0.075;
    this.hopSec = opts.hopSec ?? 0.01;
    this.earlySec = opts.earlySec ?? 0.15;
    this.notes = targets.map((t) => freshState(t));
  }

  setTolerance(cents: number): void {
    this.tolerance = cents;
  }

  get toleranceCents(): number {
    return this.tolerance;
  }

  /** Song position up to which frames have been scored. */
  get scoredUntil(): number {
    return this.lastSong;
  }

  /** The looped range the take is limited to, if any. */
  get restriction(): { start: number; end: number } | null {
    return this.range;
  }

  /** Index of the target sounding at song time `song`, or -1. */
  targetAt(song: number): number {
    const i = lastIndexAtOrBefore(this.targets, song, (t) => t.start);
    return i >= 0 && song < this.targets[i].end ? i : -1;
  }

  push(frame: SungFrame): void {
    const voiced = frame.hz > 0 && Number.isFinite(frame.hz);
    const target = frame.playing ? this.targetAt(frame.song) : -1;
    let dev = Number.NaN;
    if (target >= 0 && voiced) dev = foldCents((hzToMidi(frame.hz) - this.targets[target].midi) * 100);
    let early = -1;
    let earlyDev = Number.NaN;
    if (frame.playing) {
      const next = lastIndexAtOrBefore(this.targets, frame.song, (t) => t.start) + 1;
      const nt = this.targets[next];
      if (nt && nt.start > frame.song && nt.start - frame.song <= this.earlySec * frame.speed) {
        early = next;
        if (voiced) earlyDev = foldCents((hzToMidi(frame.hz) - nt.midi) * 100);
      }
    }
    this.queue.push({ ...frame, dev, target, early, earlyDev });
    // A frame is processed once every neighbour of its smoothing window has arrived.
    const newest = frame.t;
    while (this.cursor < this.queue.length && this.queue[this.cursor].t + this.smoothSec <= newest) {
      this.process(this.cursor++);
    }
    this.trimQueue();
  }

  /** Process every queued frame (e.g. when practice stops). */
  flush(): void {
    while (this.cursor < this.queue.length) this.process(this.cursor++);
    this.trimQueue();
  }

  /** Judge every pending note that ends at or before `song` (used at stop, after flush). */
  finalizeUntil(song: number): void {
    while (this.finalPtr < this.targets.length && this.targets[this.finalPtr].end <= song) {
      this.finalize(this.finalPtr);
      this.finalPtr++;
    }
  }

  /**
   * Only judge notes inside [start, end) (a looped section); the rest are
   * skipped, including a note that sticks out of the range so far that less
   * than `MIN_ATTEMPTABLE` of it can be sung inside. The limit holds for the
   * rest of the take, also when the loop wraps. Call right after construction
   * or reset.
   */
  restrictTo(start: number, end: number): void {
    this.range = { start, end };
    this.targets.forEach((t, i) => {
      if (!this.inRange(t) && this.notes[i].status === 'pending') {
        this.notes[i].status = 'skipped';
        this.onChange?.(i, this.notes[i]);
      }
    });
  }

  /**
   * The loop was switched off mid-take: notes starting at or after `from` that
   * were skipped for lying outside it can be judged again.
   */
  unrestrict(from: number): void {
    if (!this.range) return;
    this.range = null;
    this.targets.forEach((t, i) => {
      if (this.notes[i].status === 'skipped' && t.start >= from) {
        this.notes[i] = freshState(t);
        this.onChange?.(i, this.notes[i]);
        this.finalPtr = Math.min(this.finalPtr, i);
      }
    });
  }

  /** Forget all judgments. */
  reset(): void {
    this.queue = [];
    this.cursor = 0;
    this.last = null;
    this.pausedSinceLast = false;
    this.finalPtr = 0;
    this.lastSong = Number.NEGATIVE_INFINITY;
    this.begun = false;
    this.range = null;
    this.earlyRun = null;
    this.targets.forEach((t, i) => {
      this.notes[i] = freshState(t);
      this.onChange?.(i, this.notes[i]);
    });
  }

  summary(): SingSummary {
    let hits = 0;
    let misses = 0;
    let abs = 0;
    let w = 0;
    for (const n of this.notes) {
      if (n.status === 'hit') {
        hits++;
        abs += n.absCentsSum;
        w += n.centsWeight;
      } else if (n.status === 'miss') misses++;
    }
    const judged = hits + misses;
    return { judged, hits, misses, accuracy: judged ? hits / judged : null, meanAbsCents: w > 0 ? abs / w : null };
  }

  // ------------------------------------------------------------------------

  private process(idx: number): void {
    const f = this.queue[idx];
    if (!f.playing) {
      this.pausedSinceLast = true;
      this.earlyRun = null;
      return;
    }
    if (this.last) {
      const progressed = f.song - this.last.song;
      const expected = this.pausedSinceLast ? 0.05 : Math.max(0, f.t - this.last.t) * f.speed;
      if (progressed < -BACK_SLACK) this.jumpBack(f.song);
      else if (progressed > expected + JUMP_SLACK) this.jumpForward(this.last.song, f.song);
    }
    if (!this.begun) {
      // The take starts here (maybe mid-song): earlier notes are not judged.
      this.begun = true;
      this.beginAt(f.song);
    }
    this.last = { t: f.t, song: f.song };
    this.pausedSinceLast = false;
    this.lastSong = f.song;

    const half = (this.hopSec * f.speed) / 2;
    // Everything that ended before this frame's window has had all its frames.
    this.finalizeUntil(f.song - half);
    this.trackEarlyEntry(idx, half);

    if (f.target < 0) return;
    const target = this.targets[f.target];
    const note = this.notes[f.target];
    if (note.status === 'unscored' || note.status === 'skipped') return;
    const span = Math.max(0, Math.min(f.song + half, target.end) - Math.max(f.song - half, target.start));
    if (span <= 0) return;
    if (!Number.isFinite(f.dev)) {
      // An unvoiced moment before the first in-tune frame breaks an early entry.
      if (note.onsetMs === null && this.earlyRun?.target === f.target) this.earlyRun = null;
      return;
    }

    // Smoothed deviation: neighbours in the same note, unwrapped around this frame's value.
    const key = (g: QueuedFrame) => (g.target === f.target ? g.dev : Number.NaN);
    const smoothed = this.smoothedAt(idx, key, 'both');

    note.voiced += span;
    // Accumulate on one branch around the running mean: a note sung a tritone off flips
    // between +600 and −600 folded cents, and a plain mean of those would read ≈ 0.
    const runningMean = note.centsWeight > 0 ? note.centsSum / note.centsWeight : smoothed;
    note.centsSum += (runningMean + foldCents(smoothed - runningMean)) * span;
    note.absCentsSum += Math.abs(smoothed) * span;
    note.centsWeight += span;
    if (Math.abs(smoothed) <= this.tolerance) {
      note.inTolerance += span;
      if (note.status === 'pending' && note.inTolerance >= this.hitFraction * (target.end - target.start)) {
        note.status = 'hit';
        this.onChange?.(f.target, note);
      }
    }
    if (note.onsetMs === null) {
      // Onset: the first frame whose look-ahead average is in tune (a centred
      // average would place a pitch change half a window late).
      if (Math.abs(this.smoothedAt(idx, key, 'ahead')) <= this.tolerance) {
        const run = this.earlyRun?.target === f.target ? this.earlyRun : null;
        note.onsetMs = (((run ? run.song : f.song - half) - target.start) / f.speed) * 1000;
        this.earlyRun = null;
      } else if (this.earlyRun?.target === f.target) {
        // The early entry did not hold into the note.
        this.earlyRun = null;
      }
    }
  }

  /**
   * Frames just before a note starts: an unbroken run on that note's pitch is
   * an early entry. Holding the previous note on the same pitch class looks
   * the same, so no early entry is measured across repeated pitches.
   */
  private trackEarlyEntry(idx: number, half: number): void {
    const f = this.queue[idx];
    if (f.early < 0) return;
    const next = this.targets[f.early];
    const cur = f.target >= 0 ? this.targets[f.target] : null;
    const ambiguous = !!cur && pitchClass(cur.midi) === pitchClass(next.midi);
    const sm = this.smoothedAt(idx, (g) => (g.early === f.early ? g.earlyDev : Number.NaN), 'ahead');
    if (!ambiguous && Number.isFinite(sm) && Math.abs(sm) <= this.tolerance) {
      if (this.earlyRun?.target !== f.early) this.earlyRun = { target: f.early, song: f.song - half };
    } else if (this.earlyRun?.target === f.early) {
      this.earlyRun = null;
    }
  }

  /**
   * Mean of `pick` over the frames within ±smoothSec of real time ('both') or
   * the next smoothSec ('ahead'), unwrapped around this frame's value; NaN
   * when this frame has no value.
   */
  private smoothedAt(idx: number, pick: (g: QueuedFrame) => number, window: 'both' | 'ahead'): number {
    const f = this.queue[idx];
    const base = pick(f);
    if (!Number.isFinite(base)) return Number.NaN;
    let sum = 0;
    let n = 0;
    for (let k = window === 'both' ? idx : -1; k >= 0; k--) {
      const g = this.queue[k];
      if (f.t - g.t > this.smoothSec) break;
      const v = pick(g);
      if (g.playing && Number.isFinite(v)) {
        sum += base + foldCents(v - base);
        n++;
      }
    }
    if (window === 'ahead') {
      sum += base;
      n++;
    }
    for (let k = idx + 1; k < this.queue.length; k++) {
      const g = this.queue[k];
      if (g.t - f.t > this.smoothSec) break;
      const v = pick(g);
      if (g.playing && Number.isFinite(v)) {
        sum += base + foldCents(v - base);
        n++;
      }
    }
    return n > 0 ? sum / n : base;
  }

  private finalize(i: number): void {
    const note = this.notes[i];
    if (note.status !== 'pending') return;
    const t = this.targets[i];
    note.status = note.inTolerance >= this.hitFraction * (t.end - t.start) ? 'hit' : 'miss';
    this.onChange?.(i, note);
  }

  /** Inside the looped range (or no loop), with enough of the note inside it to be sung. */
  private inRange(t: SingTarget): boolean {
    const r = this.range;
    if (!r) return true;
    const dur = t.end - t.start;
    if (!(dur > 0)) return t.start >= r.start && t.start < r.end;
    const inside = Math.max(0, Math.min(t.end, r.end) - Math.max(t.start, r.start));
    return inside / dur >= MIN_ATTEMPTABLE - 1e-9;
  }

  /** True when a note under way at `song` can still be sung fairly from there. */
  private attemptable(t: SingTarget, song: number): boolean {
    const dur = t.end - t.start;
    if (!(dur > 0) || song <= t.start) return true;
    return (t.end - song) / dur >= MIN_ATTEMPTABLE - 1e-9;
  }

  /** Skip (do not judge) note i, if it is still open. */
  private skip(i: number): void {
    const note = this.notes[i];
    if (note.status !== 'pending') return;
    note.status = 'skipped';
    this.onChange?.(i, note);
  }

  private jumpBack(song: number): void {
    this.earlyRun = null;
    // Re-open every note that is not entirely before the new position (inside the loop, if any).
    for (let i = 0; i < this.targets.length; i++) {
      const t = this.targets[i];
      if (t.end > song) {
        const fresh = freshState(t);
        if (fresh.status === 'pending' && (!this.inRange(t) || !this.attemptable(t, song))) fresh.status = 'skipped';
        const changed = this.notes[i].status !== fresh.status || this.notes[i].inTolerance > 0;
        this.notes[i] = fresh;
        if (changed) this.onChange?.(i, fresh);
      }
    }
    // Every target before finalPtr must end at or before the new position.
    let p = 0;
    while (p < this.targets.length && this.targets[p].end <= song) p++;
    this.finalPtr = p;
  }

  /** The take's first frame: notes that ended before it, or are mostly over, are not judged. */
  private beginAt(song: number): void {
    while (this.finalPtr < this.targets.length && this.targets[this.finalPtr].end <= song) {
      this.skip(this.finalPtr);
      this.finalPtr++;
    }
    const i = this.finalPtr;
    if (i < this.targets.length && !this.attemptable(this.targets[i], song)) this.skip(i);
  }

  private jumpForward(from: number, to: number): void {
    this.earlyRun = null;
    for (let i = this.finalPtr; i < this.targets.length; i++) {
      const t = this.targets[i];
      if (t.start >= to) break;
      const note = this.notes[i];
      if (note.status !== 'pending') continue;
      if (t.end <= from) {
        // Ended before the jump: it had its chance.
        this.finalize(i);
      } else if (t.end <= to || t.start < from || !this.attemptable(t, to)) {
        // Jumped over, interrupted mid-note, or landed in too late to sing it: not judged.
        this.skip(i);
      }
    }
  }

  private trimQueue(): void {
    // Keep enough history behind the cursor for smoothing.
    if (this.cursor === 0) return;
    const keepFrom = this.queue[this.cursor - 1].t - this.smoothSec - 0.05;
    let drop = 0;
    while (drop < this.cursor - 1 && this.queue[drop].t < keepFrom) drop++;
    if (drop > 64) {
      this.queue.splice(0, drop);
      this.cursor -= drop;
    }
  }
}

/** A note's average (signed, octave-folded) deviation in cents, or null when nothing was sung on it. */
export function meanDeviationCents(n: SingNoteState): number | null {
  return n.centsWeight > 0 ? foldCents(n.centsSum / n.centsWeight) : null;
}

function freshState(t: SingTarget): SingNoteState {
  return {
    status: t.scored ? 'pending' : 'unscored',
    inTolerance: 0,
    voiced: 0,
    centsSum: 0,
    absCentsSum: 0,
    centsWeight: 0,
    onsetMs: null,
  };
}
