/**
 * Metric structure of a bar: how long it is, where its beats and beat groups
 * fall, and how "strong" each position is. The bar writer uses it to decide
 * where notes must be split and tied; the rhythm simplifier uses it to snap
 * notes to a level's grid.
 *
 * All values are in score ticks (PPQ 480).
 */
import { PPQ, type Bar, type TimeSignature } from '../types';

export const WHOLE = PPQ * 4; // 1920

export interface Meter {
  numerator: number;
  denominator: number;
  /** Length of a full bar. */
  barTicks: number;
  /** Length of one beat as written in the time signature (a quarter in x/4, an eighth in x/8). */
  beatTicks: number;
  /** The felt pulse: the beat in simple meters, a dotted beat (3 eighths) in compound meters. */
  pulseTicks: number;
  compound: boolean;
  /** Offsets inside the bar (exclusive of 0 and the bar end) where beat groups start, e.g. [960] in 4/4. */
  groupBounds: number[];
}

export function meterOf(ts: TimeSignature): Meter {
  const numerator = Math.max(1, Math.round(ts.numerator || 4));
  const denominator = [1, 2, 4, 8, 16, 32].includes(ts.denominator) ? ts.denominator : 4;
  const beatTicks = WHOLE / denominator;
  const barTicks = beatTicks * numerator;
  const compound = denominator >= 8 && numerator % 3 === 0 && numerator > 3;
  const pulseTicks = compound ? beatTicks * 3 : beatTicks;
  const pulses = Math.round(barTicks / pulseTicks);
  let groupPulses: number[];
  if (compound) groupPulses = pulses === 4 ? [2] : [];
  else if (pulses <= 3) groupPulses = [];
  else if (pulses === 4) groupPulses = [2];
  else if (pulses === 5) groupPulses = [3];
  else if (pulses === 6) groupPulses = [3];
  else if (pulses === 7) groupPulses = [4];
  else if (pulses === 9) groupPulses = [3, 6];
  else {
    groupPulses = [];
    for (let p = 4; p < pulses; p += 4) groupPulses.push(p);
  }
  return {
    numerator,
    denominator,
    barTicks,
    beatTicks,
    pulseTicks,
    compound,
    groupBounds: groupPulses.map((p) => p * pulseTicks),
  };
}

/**
 * Meter for a bar whose length differs from the time signature (not a pickup):
 * the smallest x/4, x/8, x/16 or x/32 signature that matches its length.
 */
export function meterForLength(ticks: number, base: Meter): { meter: Meter; ts: TimeSignature } {
  for (const den of [base.denominator, 4, 8, 16, 32]) {
    const unit = WHOLE / den;
    if (ticks > 0 && ticks % unit === 0) {
      const ts = { numerator: ticks / unit, denominator: den };
      return { meter: meterOf(ts), ts };
    }
  }
  // Not expressible with whole 32nds: round to the nearest 32nd.
  const num = Math.max(1, Math.round(ticks / (WHOLE / 32)));
  const ts = { numerator: num, denominator: 32 };
  return { meter: meterOf(ts), ts };
}

/**
 * Metric level of an offset inside a bar: 0 = bar line, 1 = beat-group start,
 * 2 = pulse, 3 = half pulse (or eighth in compound time), 4…: finer.
 * Higher numbers are weaker positions.
 */
export function levelAt(offset: number, meter: Meter): number {
  if (offset <= 0 || offset >= meter.barTicks) return 0;
  if (meter.groupBounds.includes(offset)) return 1;
  if (offset % meter.pulseTicks === 0) return 2;
  let unit = meter.compound ? meter.beatTicks : meter.pulseTicks / 2;
  let level = 3;
  while (unit >= 15) {
    if (Number.isInteger(unit) && offset % unit === 0) return level;
    unit /= 2;
    level++;
  }
  return 99;
}

/** Offset of a bar's first tick inside a full-length virtual bar (pickups are right-aligned). */
export function virtualStart(bar: Pick<Bar, 'ticks' | 'pickup'>, meter: Meter): number {
  return bar.pickup && bar.ticks < meter.barTicks ? meter.barTicks - bar.ticks : 0;
}

/** Index of the bar containing `tick` (last bar whose start is <= tick), clamped. */
export function barIndexAt(bars: Pick<Bar, 'tick'>[], tick: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  if (hi < 0) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (bars[mid].tick <= tick) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Total length of the bar grid in ticks. */
export function gridEnd(bars: Pick<Bar, 'tick' | 'ticks'>[]): number {
  if (bars.length === 0) return 0;
  const last = bars[bars.length - 1];
  return last.tick + last.ticks;
}

/**
 * Snap a tick to a grid of `unit` ticks measured from the (virtual) start of
 * its bar, so pickups and odd-length bars keep a musical grid.
 */
export function snapTick(tick: number, unit: number, bars: Bar[], meter: Meter): number {
  if (bars.length === 0 || unit <= 0) return Math.round(tick / Math.max(1, unit)) * Math.max(1, unit);
  const end = gridEnd(bars);
  if (tick >= end) return end;
  if (tick <= bars[0].tick) return bars[0].tick;
  const bar = bars[barIndexAt(bars, tick)];
  const v0 = virtualStart(bar, meter);
  const off = tick - bar.tick + v0;
  let snapped = Math.round(off / unit) * unit;
  snapped = Math.max(v0, Math.min(v0 + bar.ticks, snapped));
  return bar.tick + snapped - v0;
}
