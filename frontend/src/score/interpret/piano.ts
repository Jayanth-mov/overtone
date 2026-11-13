/**
 * Piano helpers: close-position voicings that move as little as possible from
 * one chord to the next ("closest inversion"), and splitting a transcribed
 * piano part between the hands.
 */
import { mod12 } from './music';

/** Lowest MIDI note with pitch class `pc` at or above `lo`. */
export function pitchAtOrAbove(pc: number, lo: number): number {
  return lo + mod12(pc - lo);
}

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
}

function voiceLeadingCost(a: number[], b: number[]): number {
  if (a.length === b.length) return a.reduce((acc, v, i) => acc + Math.abs(v - b[i]), 0);
  return Math.abs(mean(a) - mean(b)) * Math.max(a.length, b.length);
}

/**
 * Close-position voicing of `pcs` (root first) with every note in [lo, hi]
 * and at most `maxSpan` semitones wide. With `prev`, the inversion that
 * moves the voices least is chosen; without it, the one centred nearest
 * `target`. Root position wins ties.
 */
export function closestVoicing(
  pcs: number[],
  prev: number[] | null,
  lo: number,
  hi: number,
  target: number,
  maxSpan = Infinity,
): number[] {
  const uniq: number[] = [];
  for (const p of pcs) if (!uniq.includes(mod12(p))) uniq.push(mod12(p));
  if (uniq.length === 0) return [];
  let best: number[] | null = null;
  let bestCost = Infinity;
  for (let r = 0; r < uniq.length; r++) {
    const order = [...uniq.slice(r), ...uniq.slice(0, r)];
    for (let bottom = pitchAtOrAbove(order[0], lo); bottom <= hi; bottom += 12) {
      const notes = [bottom];
      let cur = bottom;
      for (let k = 1; k < order.length; k++) {
        cur += mod12(order[k] - cur) || 12;
        notes.push(cur);
      }
      if (notes[notes.length - 1] > hi || notes[notes.length - 1] - notes[0] > maxSpan) continue;
      let cost = prev && prev.length ? voiceLeadingCost(notes, [...prev].sort((a, b) => a - b)) : Math.abs(mean(notes) - target);
      if (r !== 0) cost += 0.25;
      if (cost < bestCost) {
        bestCost = cost;
        best = notes;
      }
    }
  }
  if (best) return best;
  // The range is too narrow for the full chord: stack upward from the root anyway.
  const notes = [pitchAtOrAbove(uniq[0], lo)];
  for (let k = 1; k < uniq.length; k++) notes.push(notes[k - 1] + (mod12(uniq[k] - notes[k - 1]) || 12));
  return notes;
}

/**
 * Reduce a chord for one hand: at most `max` notes, all within `span`
 * semitones. The right hand keeps the top (melody) note and the notes just
 * below it; the left hand keeps the bass note and the notes just above it.
 */
export function limitChord(midis: number[], max: number, span: number, keep: 'top' | 'bottom'): number[] {
  const sorted = [...new Set(midis)].sort((a, b) => a - b);
  if (sorted.length === 0) return sorted;
  if (keep === 'top') {
    const top = sorted[sorted.length - 1];
    const within = sorted.filter((m) => top - m <= span);
    return within.slice(Math.max(0, within.length - max));
  }
  const bottom = sorted[0];
  const within = sorted.filter((m) => m - bottom <= span);
  return within.slice(0, max);
}

export interface HandNote {
  tick: number;
  midi: number;
}

/**
 * Assign each note of a transcribed piano part to a hand. Notes struck
 * together are split at the point that keeps each hand near its running
 * centre and within a playable span (about a ninth).
 */
export function splitHands<N extends HandNote>(notes: N[]): { right: N[]; left: N[] } {
  const right: N[] = [];
  const left: N[] = [];
  const byTick = new Map<number, N[]>();
  for (const n of notes) {
    const list = byTick.get(n.tick) ?? [];
    list.push(n);
    byTick.set(n.tick, list);
  }
  let rhCenter = 67;
  let lhCenter = 50;
  for (const tick of [...byTick.keys()].sort((a, b) => a - b)) {
    const group = byTick.get(tick)!.sort((a, b) => a.midi - b.midi);
    let bestSplit = 0;
    let bestCost = Infinity;
    for (let i = 0; i <= group.length; i++) {
      const l = group.slice(0, i).map((n) => n.midi);
      const r = group.slice(i).map((n) => n.midi);
      let cost = l.reduce((a, m) => a + Math.abs(m - lhCenter), 0) + r.reduce((a, m) => a + Math.abs(m - rhCenter), 0);
      if (l.length > 1 && l[l.length - 1] - l[0] > 14) cost += 40;
      if (r.length > 1 && r[r.length - 1] - r[0] > 14) cost += 40;
      if (cost < bestCost) {
        bestCost = cost;
        bestSplit = i;
      }
    }
    const l = group.slice(0, bestSplit);
    const r = group.slice(bestSplit);
    left.push(...l);
    right.push(...r);
    if (l.length) lhCenter = 0.8 * lhCenter + 0.2 * mean(l.map((n) => n.midi));
    if (r.length) rhCenter = 0.8 * rhCenter + 0.2 * mean(r.map((n) => n.midi));
    // Keep the hands apart so the centres never cross.
    if (rhCenter - lhCenter < 10) {
      const mid = (rhCenter + lhCenter) / 2;
      rhCenter = mid + 5;
      lhCenter = mid - 5;
    }
  }
  return { right, left };
}
