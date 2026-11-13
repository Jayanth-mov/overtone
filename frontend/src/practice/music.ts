/**
 * Small music-math helpers shared by the practice engine and its views.
 * Pitches are MIDI note numbers (60 = middle C, 69 = A4 = 440 Hz); fractional
 * values are allowed for detected pitches.
 */

const SHARP_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

export function hzToMidi(hz: number): number {
  return 69 + 12 * Math.log2(hz / 440);
}

export function midiToHz(midi: number): number {
  return 440 * 2 ** ((midi - 69) / 12);
}

/** Pitch class 0..11 (C = 0) of a (possibly fractional) MIDI pitch, rounded to the nearest semitone. */
export function pitchClass(midi: number): number {
  return ((Math.round(midi) % 12) + 12) % 12;
}

/**
 * Fold a cents deviation into one octave, [-600, 600). Singing an octave below
 * or above the target (or the pitch tracker jumping an octave) is not an error.
 */
export function foldCents(cents: number): number {
  const c = (((cents + 600) % 1200) + 1200) % 1200;
  return c - 600;
}

/** Octave-folded deviation of a detected pitch from a target, in cents. */
export function foldedCentsOff(detectedMidi: number, targetMidi: number): number {
  return foldCents((detectedMidi - targetMidi) * 100);
}

/**
 * The detected pitch moved by whole octaves so it sits as close as possible to
 * the reference. Used to draw a live trace next to the target it is sung against.
 */
export function foldTowards(detectedMidi: number, referenceMidi: number): number {
  return referenceMidi + foldCents((detectedMidi - referenceMidi) * 100) / 100;
}

export function isBlackKey(midi: number): boolean {
  const pc = pitchClass(midi);
  return pc === 1 || pc === 3 || pc === 6 || pc === 8 || pc === 10;
}

export function pitchClassName(pc: number, flats = false): string {
  return (flats ? FLAT_NAMES : SHARP_NAMES)[((pc % 12) + 12) % 12];
}

/** "C4", "F#3" (or "Gb3" with flats). */
export function midiName(midi: number, flats = false): string {
  const m = Math.round(midi);
  return `${pitchClassName(m, flats)}${Math.floor(m / 12) - 1}`;
}

/** Signed cents with a typographic minus, e.g. "+12¢", "−7¢". */
export function formatCents(cents: number): string {
  const r = Math.round(cents);
  if (r === 0) return '±0¢';
  return `${r > 0 ? '+' : '−'}${Math.abs(r)}¢`;
}

/** Signed milliseconds, e.g. "+12 ms", "−30 ms". */
export function formatMs(ms: number): string {
  const r = Math.round(ms);
  if (r === 0) return '0 ms';
  return `${r > 0 ? '+' : '−'}${Math.abs(r)} ms`;
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Median of a list (NaN for an empty list). Does not modify the input. */
export function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Index of the last element with key(el) <= x in a list sorted by key, or -1. */
export function lastIndexAtOrBefore<T>(list: readonly T[], x: number, key: (el: T) => number): number {
  let lo = 0;
  let hi = list.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (key(list[mid]) <= x) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/** Index of the first element with key(el) >= x in a list sorted by key (list.length if none). */
export function firstIndexAtOrAfter<T>(list: readonly T[], x: number, key: (el: T) => number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(list[mid]) < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
