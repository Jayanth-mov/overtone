/**
 * Vocal range fitting: find the octave (and, for "Fit to my range", the
 * transposition) that puts a melody inside a singer's comfortable range.
 * Cost = semitones outside the range, weighted by how long each note lasts.
 */
import type { VocalRange } from '../../state/interpretation';
import { mod12 } from './music';

export interface PitchedSpan {
  midi: number;
  dur: number;
}

/** Duration-weighted semitones outside [low, high] after shifting the melody by `shift`. */
export function rangeCost(notes: PitchedSpan[], shift: number, range: Pick<VocalRange, 'low' | 'high'>): number {
  let cost = 0;
  for (const n of notes) {
    const m = n.midi + shift;
    const out = m < range.low ? range.low - m : m > range.high ? m - range.high : 0;
    cost += out * Math.max(1, n.dur);
  }
  return cost;
}

function centreDistance(notes: PitchedSpan[], shift: number, range: Pick<VocalRange, 'low' | 'high'>): number {
  if (notes.length === 0) return 0;
  const lo = Math.min(...notes.map((n) => n.midi)) + shift;
  const hi = Math.max(...notes.map((n) => n.midi)) + shift;
  return Math.abs((lo + hi) / 2 - (range.low + range.high) / 2);
}

/** Best octave shift (a multiple of 12) for the melody in the range; 0 when there is no melody. */
export function bestOctaveShift(notes: PitchedSpan[], range: Pick<VocalRange, 'low' | 'high'>): number {
  if (notes.length === 0) return 0;
  let best = 0;
  let bestCost = Infinity;
  for (let k = -3; k <= 3; k++) {
    const shift = 12 * k;
    const cost = rangeCost(notes, shift, range) * 1000 + centreDistance(notes, shift, range);
    if (cost < bestCost - 1e-9 || (Math.abs(cost - bestCost) < 1e-9 && Math.abs(shift) < Math.abs(best))) {
      best = shift;
      bestCost = cost;
    }
  }
  return best;
}

export interface RangeFit {
  /** Key change in semitones, -6..+6 (what the transpose control should be set to). */
  transpose: number;
  /** Extra octave shift for the notation (multiple of 12). */
  octave: number;
  /** Notes still outside the range after the fit. */
  outside: number;
  low: number;
  high: number;
}

/** Cost of one semitone of key change in `fitToRange`; larger than any centring gain inside a vocal range. */
const KEY_CHANGE_COST = 25;

/**
 * The smallest key change (−6…+6 semitones) plus an octave that best fits the
 * melody into the range. In order: fewest (duration-weighted) semitones
 * outside the range, then the smallest key change (a melody that already fits
 * keeps the song key), then the most centred fit (−1 vs +1).
 */
export function fitToRange(notes: PitchedSpan[], range: Pick<VocalRange, 'low' | 'high'>): RangeFit | null {
  if (notes.length === 0) return null;
  let best: { t: number; o: number; cost: number } | null = null;
  for (let t = -6; t <= 6; t++) {
    const o = bestOctaveShift(notes.map((n) => ({ midi: n.midi + t, dur: n.dur })), range);
    const cost = rangeCost(notes, t + o, range) * 1000 + Math.abs(t) * KEY_CHANGE_COST + centreDistance(notes, t + o, range);
    if (!best || cost < best.cost - 1e-9) best = { t, o, cost };
  }
  const shift = best!.t + best!.o;
  const outside = notes.filter((n) => n.midi + shift < range.low || n.midi + shift > range.high).length;
  return {
    transpose: best!.t,
    octave: best!.o,
    outside,
    low: Math.min(...notes.map((n) => n.midi)) + shift,
    high: Math.max(...notes.map((n) => n.midi)) + shift,
  };
}

/** Pitch-class distance (0..6) between two MIDI notes. */
export function pcDistance(a: number, b: number): number {
  const d = mod12(a - b);
  return Math.min(d, 12 - d);
}
