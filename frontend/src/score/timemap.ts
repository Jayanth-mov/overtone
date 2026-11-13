/**
 * Seconds <-> ticks conversion from a score's bar list (its tempo map).
 *
 * Mapping is piecewise linear between consecutive beats. Each bar lists the
 * time of each of its beats (`beats_s`); a beat is PPQ * 4 / denominator ticks
 * long. Before the first beat and after the last bar we extrapolate with the
 * nearest beat's tempo. The backend implements the same rules.
 */
import type { Bar, Score, TimeSignature } from './types';

export interface BeatPosition {
  /** 0-based bar index (into score.bars). */
  bar: number;
  /** 0-based beat within the bar. */
  beat: number;
  /** 0..1 progress through the beat. */
  fraction: number;
}

export interface TimeMap {
  readonly ppq: number;
  readonly beatTicks: number;
  readonly totalTicks: number;
  tickToSeconds(tick: number): number;
  secondsToTick(seconds: number): number;
  /** Index of the bar containing `tick` (clamped to the score). */
  barAtTick(tick: number): number;
  /** Index of the bar containing `seconds` (clamped to the score). */
  barAtSeconds(seconds: number): number;
  /** Musical position of a time. */
  positionAtSeconds(seconds: number): BeatPosition;
  /** "bar.beat" display string, 1-based like a DAW ("12.3"). */
  formatBarsBeats(seconds: number): string;
}

interface Anchor {
  tick: number;
  seconds: number;
}

export function beatTicksFor(ppq: number, ts: TimeSignature): number {
  return Math.round((ppq * 4) / ts.denominator);
}

export function buildTimeMap(score: Pick<Score, 'bars' | 'ppq' | 'time_signature'>): TimeMap {
  const ppq = score.ppq;
  const beatTicks = beatTicksFor(ppq, score.time_signature);
  const bars: Bar[] = score.bars;

  // Flatten to anchors: one per beat, plus the end of the last bar.
  const anchors: Anchor[] = [];
  for (const bar of bars) {
    bar.beats_s.forEach((s, i) => {
      anchors.push({ tick: bar.tick + i * beatTicks, seconds: s });
    });
  }
  if (bars.length > 0) {
    const last = bars[bars.length - 1];
    anchors.push({ tick: last.tick + last.ticks, seconds: last.end_s });
  }
  // Defensive: keep anchors strictly increasing in both axes.
  const clean: Anchor[] = [];
  for (const a of anchors) {
    const prev = clean[clean.length - 1];
    if (!prev || (a.tick > prev.tick && a.seconds > prev.seconds)) clean.push(a);
  }

  const totalTicks = bars.length ? bars[bars.length - 1].tick + bars[bars.length - 1].ticks : 0;

  const fallbackSecondsPerTick = 0.5 / ppq; // 120 BPM if the score has no beats

  function segmentIndexByTick(tick: number): number {
    // Largest i with clean[i].tick <= tick, clamped to [0, n-2].
    let lo = 0;
    let hi = clean.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (clean[mid].tick <= tick) lo = mid;
      else hi = mid - 1;
    }
    return Math.max(0, Math.min(lo, clean.length - 2));
  }

  function segmentIndexBySeconds(seconds: number): number {
    let lo = 0;
    let hi = clean.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (clean[mid].seconds <= seconds) lo = mid;
      else hi = mid - 1;
    }
    return Math.max(0, Math.min(lo, clean.length - 2));
  }

  function tickToSeconds(tick: number): number {
    if (clean.length < 2) {
      const origin = clean[0]?.seconds ?? 0;
      const originTick = clean[0]?.tick ?? 0;
      return origin + (tick - originTick) * fallbackSecondsPerTick;
    }
    const i = segmentIndexByTick(tick);
    const a = clean[i];
    const b = clean[i + 1];
    return a.seconds + ((tick - a.tick) * (b.seconds - a.seconds)) / (b.tick - a.tick);
  }

  function secondsToTick(seconds: number): number {
    if (clean.length < 2) {
      const origin = clean[0]?.seconds ?? 0;
      const originTick = clean[0]?.tick ?? 0;
      return originTick + (seconds - origin) / fallbackSecondsPerTick;
    }
    const i = segmentIndexBySeconds(seconds);
    const a = clean[i];
    const b = clean[i + 1];
    return a.tick + ((seconds - a.seconds) * (b.tick - a.tick)) / (b.seconds - a.seconds);
  }

  function barAtTick(tick: number): number {
    if (bars.length === 0) return 0;
    let lo = 0;
    let hi = bars.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (bars[mid].tick <= tick) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  function barAtSeconds(seconds: number): number {
    if (bars.length === 0) return 0;
    let lo = 0;
    let hi = bars.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (bars[mid].start_s <= seconds) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  function positionAtSeconds(seconds: number): BeatPosition {
    if (bars.length === 0) return { bar: 0, beat: 0, fraction: 0 };
    const tick = secondsToTick(seconds);
    const barIdx = barAtTick(tick);
    const bar = bars[barIdx];
    const within = Math.max(0, tick - bar.tick);
    const beat = Math.min(Math.floor(within / beatTicks), Math.max(0, bar.beats_s.length - 1));
    const fraction = Math.min(1, Math.max(0, (within - beat * beatTicks) / beatTicks));
    return { bar: barIdx, beat, fraction };
  }

  function formatBarsBeats(seconds: number): string {
    if (bars.length === 0) return '1.1';
    const pos = positionAtSeconds(seconds);
    const bar = bars[pos.bar];
    // Pickup bars display as bar "0"; regular bars as index (+1 when there is no pickup).
    const hasPickup = bars[0]?.pickup ?? false;
    const barNumber = hasPickup ? bar.index : bar.index + 1;
    return `${barNumber}.${pos.beat + 1}`;
  }

  return {
    ppq,
    beatTicks,
    totalTicks,
    tickToSeconds,
    secondsToTick,
    barAtTick,
    barAtSeconds,
    positionAtSeconds,
    formatBarsBeats,
  };
}

/** Format seconds as m:ss.d (Audition-style time display uses m:ss.ddd). */
export function formatTime(seconds: number, decimals = 3): string {
  const d = Math.max(0, Math.min(6, Math.floor(decimals) || 0));
  const scale = 10 ** d;
  // Round to the shown precision first, so a fraction that rounds up carries
  // into the seconds and minutes (5.9996 s reads 0:06.000, not 0:05.000).
  const units = Number.isFinite(seconds) ? Math.round(Math.abs(seconds) * scale) : 0;
  const sign = seconds < 0 && units > 0 ? '-' : '';
  const whole = Math.floor(units / scale);
  const minutes = Math.floor(whole / 60);
  const secs = whole - minutes * 60;
  const frac = d > 0 ? `.${String(units - whole * scale).padStart(d, '0')}` : '';
  return `${sign}${minutes}:${String(secs).padStart(2, '0')}${frac}`;
}
