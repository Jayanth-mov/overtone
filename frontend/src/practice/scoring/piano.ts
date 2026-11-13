/**
 * Piano (MIDI keyboard) matcher: pairs note-on events with target notes.
 *
 * Timing windows are in real time (what the player feels): ±40 ms "perfect",
 * ±70 ms "good" (research brief §4). Event and target times are song seconds,
 * so a window of w real seconds spans w × speed song seconds.
 *
 * Each note-on is matched to the closest pending target of the same pitch
 * inside the good window. Unmatched notes are "wrong" when a target was due
 * at that moment (the player aimed for a note and pressed another key) and
 * "extra" otherwise. Targets whose window passes without a match are missed.
 */
import { firstIndexAtOrAfter } from '../music';

export const PERFECT_MS = 40;
export const GOOD_MS = 70;

export type Hand = 'L' | 'R';
export type HandFilter = 'right' | 'left' | 'both';

export interface PianoTarget {
  start: number;
  end: number;
  midi: number;
  hand: Hand;
  /** False for notes of the hand that is not being practiced: shown, not judged. */
  scored: boolean;
}

export type PianoStatus = 'pending' | 'perfect' | 'good' | 'miss' | 'skipped' | 'unscored';

export interface PianoNoteState {
  status: PianoStatus;
  /** Real-time ms, positive = late. Null when not matched or matched in wait mode. */
  errorMs: number | null;
  /** Matched while wait mode held the song. */
  waited: boolean;
}

export interface PlayedNote {
  midi: number;
  /** Song position heard when the key went down. */
  song: number;
  speed: number;
}

export type PlayedKind = 'perfect' | 'good' | 'wrong' | 'extra' | 'ignored';

export interface PlayedResult {
  kind: PlayedKind;
  midi: number;
  song: number;
  /** Matched target, or for "wrong" the target that was due; -1 if none. */
  target: number;
  errorMs: number | null;
}

export interface PianoSummary {
  perfect: number;
  good: number;
  miss: number;
  wrong: number;
  extra: number;
  judged: number;
  hits: number;
  /** hits / (judged + wrong + extra): every wrong or extra note counts like a miss. */
  accuracy: number | null;
}

export class PianoMatcher {
  readonly notes: PianoNoteState[];
  played: PlayedResult[] = [];
  onChange: ((index: number, state: PianoNoteState) => void) | null = null;

  private readonly perfectMs: number;
  private readonly goodMs: number;
  /** All targets before this index are judged (or not pending). */
  private missPtr = 0;
  /** Looped range the take is limited to (targets starting outside it are never judged), or null. */
  private range: { start: number; end: number } | null = null;

  constructor(
    readonly targets: readonly PianoTarget[],
    opts: { perfectMs?: number; goodMs?: number } = {},
  ) {
    this.perfectMs = opts.perfectMs ?? PERFECT_MS;
    this.goodMs = opts.goodMs ?? GOOD_MS;
    this.notes = targets.map(fresh);
  }

  /** Good window in song seconds at the given speed. */
  windowSong(speed: number): number {
    return (this.goodMs / 1000) * speed;
  }

  noteOn(e: PlayedNote): PlayedResult {
    const w = this.windowSong(e.speed);
    const lo = firstIndexAtOrAfter(this.targets, e.song - w, (t) => t.start);
    let best = -1;
    let bestDist = Infinity;
    let otherHand = false;
    let repeated = false;
    let due = -1;
    let dueDist = Infinity;
    for (let i = lo; i < this.targets.length; i++) {
      const t = this.targets[i];
      if (t.start > e.song + w) break;
      const dist = Math.abs(t.start - e.song);
      const st = this.notes[i].status;
      if (t.midi === e.midi) {
        if (st === 'pending' && dist < bestDist) {
          best = i;
          bestDist = dist;
        } else if (st === 'unscored') otherHand = true;
        else if (st === 'perfect' || st === 'good') repeated = true;
      }
      if (t.scored && st !== 'skipped' && dist < dueDist) {
        due = i;
        dueDist = dist;
      }
    }

    let result: PlayedResult;
    if (best >= 0) {
      const t = this.targets[best];
      const errorMs = ((e.song - t.start) / e.speed) * 1000;
      const kind = Math.abs(errorMs) <= this.perfectMs ? 'perfect' : 'good';
      const note = this.notes[best];
      note.status = kind;
      note.errorMs = errorMs;
      note.waited = false;
      this.onChange?.(best, note);
      result = { kind, midi: e.midi, song: e.song, target: best, errorMs };
    } else if (otherHand) {
      result = { kind: 'ignored', midi: e.midi, song: e.song, target: -1, errorMs: null };
    } else if (!repeated && due >= 0) {
      result = { kind: 'wrong', midi: e.midi, song: e.song, target: due, errorMs: null };
    } else {
      result = { kind: 'extra', midi: e.midi, song: e.song, target: -1, errorMs: null };
    }
    this.played.push(result);
    return result;
  }

  /** Wait mode: the player pressed this target's key while the song was held for it. */
  acceptWaiting(index: number, song: number): void {
    const note = this.notes[index];
    if (!note || note.status !== 'pending') return;
    note.status = 'good';
    note.errorMs = null;
    note.waited = true;
    this.onChange?.(index, note);
    this.played.push({ kind: 'good', midi: this.targets[index].midi, song, target: index, errorMs: null });
  }

  /** Wait mode: a key that is not part of the chord being waited for. */
  rejectWaiting(midi: number, song: number, due: number): void {
    this.played.push({ kind: 'wrong', midi, song, target: due, errorMs: null });
  }

  /**
   * Wait mode: a key went down while the song is held for `group` (indices of
   * the chord's targets). A key of the chord that is still pending is accepted
   * ('good'). Pressing a chord key that was already accepted again (players
   * often re-strike the whole chord), or a key the other hand plays at this
   * point while only one hand is practiced, is 'ignored', as it would be during
   * playback. Anything else is 'wrong'.
   */
  pressWhileWaiting(midi: number, song: number, group: readonly number[], speed = 1): PlayedResult {
    const pending = group.find((i) => this.targets[i]?.midi === midi && this.notes[i]?.status === 'pending');
    if (pending !== undefined) {
      this.acceptWaiting(pending, song);
      return { kind: 'good', midi, song, target: pending, errorMs: null };
    }
    const first = this.targets[group[0]];
    const w = this.windowSong(speed);
    const repeat = group.some((i) => this.targets[i]?.midi === midi);
    const otherHand =
      !!first &&
      this.targets.some((t, i) => t.midi === midi && this.notes[i].status === 'unscored' && Math.abs(t.start - first.start) <= w);
    if (repeat || otherHand) {
      const result: PlayedResult = { kind: 'ignored', midi, song, target: -1, errorMs: null };
      this.played.push(result);
      return result;
    }
    const due = group[0] ?? -1;
    this.rejectWaiting(midi, song, due);
    return { kind: 'wrong', midi, song, target: due, errorMs: null };
  }

  /**
   * A take starts at `song` (maybe mid-song): targets whose window has already
   * passed were never attempted and are skipped, not missed.
   */
  begin(song: number, speed: number): void {
    const w = this.windowSong(speed);
    while (this.missPtr < this.targets.length && this.targets[this.missPtr].start + w < song) {
      const note = this.notes[this.missPtr];
      if (note.status === 'pending') {
        note.status = 'skipped';
        this.onChange?.(this.missPtr, note);
      }
      this.missPtr++;
    }
  }

  /** Mark targets whose good window has passed at `songNow` as missed. */
  advance(songNow: number, speed: number): void {
    const w = this.windowSong(speed);
    while (this.missPtr < this.targets.length && this.targets[this.missPtr].start + w < songNow) {
      const note = this.notes[this.missPtr];
      if (note.status === 'pending') {
        note.status = 'miss';
        this.onChange?.(this.missPtr, note);
      }
      this.missPtr++;
    }
  }

  /**
   * Seek or loop back to `song`: re-open targets from there and forget later
   * key presses. Targets outside a looped range stay skipped.
   */
  jumpBack(song: number, speed: number): void {
    const w = this.windowSong(speed);
    for (let i = 0; i < this.targets.length; i++) {
      if (this.targets[i].start >= song - w) {
        const f = fresh(this.targets[i]);
        if (f.status === 'pending' && !this.inRange(this.targets[i])) f.status = 'skipped';
        const changed = this.notes[i].status !== f.status;
        this.notes[i] = f;
        if (changed) this.onChange?.(i, f);
      }
    }
    this.played = this.played.filter((p) => p.song < song - w);
    this.missPtr = firstIndexAtOrAfter(this.targets, song - w, (t) => t.start);
  }

  /** Seek forward from `from` to `to`: targets in between are not judged. */
  jumpForward(from: number, to: number, speed: number): void {
    const w = this.windowSong(speed);
    for (let i = this.missPtr; i < this.targets.length; i++) {
      const t = this.targets[i];
      if (t.start >= to - w) break;
      const note = this.notes[i];
      if (note.status !== 'pending') continue;
      if (t.start + w < from) note.status = 'miss';
      else note.status = 'skipped';
      this.onChange?.(i, note);
    }
  }

  /**
   * Only judge targets starting inside [start, end) (a looped section). The
   * limit holds for the rest of the take, also when the loop wraps.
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
   * The loop was switched off mid-take: targets starting at or after `from`
   * that were skipped for lying outside it can be judged again.
   */
  unrestrict(from: number): void {
    if (!this.range) return;
    this.range = null;
    let first = -1;
    this.targets.forEach((t, i) => {
      if (this.notes[i].status === 'skipped' && t.start >= from) {
        this.notes[i] = fresh(t);
        this.onChange?.(i, this.notes[i]);
        if (first < 0) first = i;
      }
    });
    if (first >= 0) this.missPtr = Math.min(this.missPtr, first);
  }

  /** The looped range the take is limited to, if any. */
  get restriction(): { start: number; end: number } | null {
    return this.range;
  }

  reset(): void {
    this.range = null;
    this.targets.forEach((t, i) => {
      this.notes[i] = fresh(t);
      this.onChange?.(i, this.notes[i]);
    });
    this.played = [];
    this.missPtr = 0;
  }

  private inRange(t: PianoTarget): boolean {
    const r = this.range;
    return !r || (t.start >= r.start - 0.001 && t.start < r.end);
  }

  summary(): PianoSummary {
    let perfect = 0;
    let good = 0;
    let miss = 0;
    for (const n of this.notes) {
      if (n.status === 'perfect') perfect++;
      else if (n.status === 'good') good++;
      else if (n.status === 'miss') miss++;
    }
    let wrong = 0;
    let extra = 0;
    for (const p of this.played) {
      if (p.kind === 'wrong') wrong++;
      else if (p.kind === 'extra') extra++;
    }
    const hits = perfect + good;
    const judged = hits + miss;
    const denom = judged + wrong + extra;
    return { perfect, good, miss, wrong, extra, judged, hits, accuracy: denom > 0 ? hits / denom : null };
  }
}

function fresh(t: PianoTarget): PianoNoteState {
  return { status: t.scored ? 'pending' : 'unscored', errorMs: null, waited: false };
}

/**
 * Groups of targets that start together (a chord), as index lists, for wait mode.
 * Notes within `toleranceSec` of the group's first onset belong to the group.
 */
export function onsetGroups(targets: readonly PianoTarget[], toleranceSec = 0.035): number[][] {
  const groups: number[][] = [];
  let current: number[] = [];
  let groupStart = Number.NEGATIVE_INFINITY;
  targets.forEach((t, i) => {
    if (!t.scored) return;
    if (current.length && t.start - groupStart <= toleranceSec) {
      current.push(i);
    } else {
      if (current.length) groups.push(current);
      current = [i];
      groupStart = t.start;
    }
  });
  if (current.length) groups.push(current);
  return groups;
}
