/**
 * Time display and parsing in the user's chosen format (useView.timeFormat):
 * - 'time': m:ss.mmm (Audition-style decimal time)
 * - 'bars': bar.beat.tick, 1-based bar and beat, ticks within the beat
 *   (480 per quarter note). A pickup bar is bar "0", like the rest of the app.
 *   Lengths in bars format are 0-based counts: "2.1.240" = 2 bars, 1 beat, 240 ticks.
 * Without a score (no bars yet) the bars format falls back to time.
 */
import { beatTicksFor, buildTimeMap, formatTime, type TimeMap } from '../score/timemap';
import type { Bar, Score } from '../score/types';

export type TimeFormatId = 'time' | 'bars';

export interface MusicalClock {
  map: TimeMap;
  bars: Bar[];
  hasPickup: boolean;
  beatTicks: number;
  /** Ticks in a full bar of the song's meter. */
  barTicks: number;
}

const clockCache = new WeakMap<Score, MusicalClock>();

/** Build (and cache per score object) the musical clock, or null when the score has no bars. */
export function musicalClock(score: Score | null | undefined): MusicalClock | null {
  if (!score || !score.bars || score.bars.length === 0) return null;
  const cached = clockCache.get(score);
  if (cached) return cached;
  const beatTicks = beatTicksFor(score.ppq, score.time_signature);
  const clock: MusicalClock = {
    map: buildTimeMap(score),
    bars: score.bars,
    hasPickup: score.bars[0]?.pickup ?? false,
    beatTicks,
    barTicks: beatTicks * Math.max(1, score.time_signature.numerator),
  };
  clockCache.set(score, clock);
  return clock;
}

/** Display number of a bar (index into score.bars). */
export function barNumber(clock: MusicalClock, barIndex: number): number {
  const bar = clock.bars[Math.max(0, Math.min(barIndex, clock.bars.length - 1))];
  return clock.hasPickup ? bar.index : bar.index + 1;
}

const pad3 = (n: number) => String(Math.max(0, Math.round(n))).padStart(3, '0');

/** Format a song position. */
export function formatPosition(seconds: number, format: TimeFormatId, clock: MusicalClock | null): string {
  if (!Number.isFinite(seconds)) return '—';
  if (format !== 'bars' || !clock) return formatTime(seconds, 3);
  const tick = Math.max(clock.bars[0].tick, Math.round(clock.map.secondsToTick(seconds)));
  const barIdx = clock.map.barAtTick(tick);
  const bar = clock.bars[barIdx];
  const within = tick - bar.tick;
  const beatsInBar = Math.max(1, Math.round(bar.ticks / clock.beatTicks));
  // Past the last bar line, keep counting whole bars of the song's meter.
  if (barIdx === clock.bars.length - 1 && within >= bar.ticks) {
    const over = within - bar.ticks;
    const extraBars = Math.floor(over / clock.barTicks) + 1;
    const rem = over - (extraBars - 1) * clock.barTicks;
    const beat = Math.floor(rem / clock.beatTicks);
    return `${barNumber(clock, barIdx) + extraBars}.${beat + 1}.${pad3(rem - beat * clock.beatTicks)}`;
  }
  const beat = Math.min(Math.floor(within / clock.beatTicks), beatsInBar - 1);
  const sub = within - beat * clock.beatTicks;
  return `${barNumber(clock, barIdx)}.${beat + 1}.${pad3(sub)}`;
}

/** Format the length of [start, end]. */
export function formatLength(start: number, end: number, format: TimeFormatId, clock: MusicalClock | null): string {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '—';
  if (format !== 'bars' || !clock) return formatTime(Math.max(0, end - start), 3);
  const ticks = Math.max(0, Math.round(clock.map.secondsToTick(end) - clock.map.secondsToTick(start)));
  const bars = Math.floor(ticks / clock.barTicks);
  const rem = ticks - bars * clock.barTicks;
  const beats = Math.floor(rem / clock.beatTicks);
  return `${bars}.${beats}.${pad3(rem - beats * clock.beatTicks)}`;
}

/**
 * Parse decimal time: "1:23.456", "83.5" (seconds), "1:02:03.5" (h:m:s), "-0:01".
 * Returns seconds or null.
 */
export function parseTime(text: string): number | null {
  const s = text.trim();
  if (!s) return null;
  const neg = s.startsWith('-');
  const body = neg ? s.slice(1).trim() : s;
  const parts = body.split(':');
  if (parts.length > 3 || parts.some((p) => p === '')) return null;
  let total = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const isLast = i === parts.length - 1;
    if (isLast ? !/^(\d+(\.\d*)?|\.\d+)$/.test(p) : !/^\d+$/.test(p)) return null;
    const v = parseFloat(p);
    // Seconds and minutes fields after the first must stay below 60.
    if (i > 0 && v >= 60) return null;
    total = total * 60 + v;
  }
  return neg ? -total : total;
}

/** bar[.beat[.tick]] with "." or space separators; anything with ":" is decimal time. */
const BARS_RE = /^(-?\d+)(?:[.\s](\d+))?(?:[.\s](\d+))?$/;

/** Parse a position typed in the given format (decimal time is always accepted with a ":"). */
export function parsePosition(text: string, format: TimeFormatId, clock: MusicalClock | null): number | null {
  const s = text.trim();
  if (format !== 'bars' || !clock || s.includes(':')) return parseTime(s);
  const m = BARS_RE.exec(s);
  if (!m) return parseTime(s);
  const barNo = parseInt(m[1], 10);
  const beat = m[2] !== undefined ? parseInt(m[2], 10) : 1;
  const sub = m[3] !== undefined ? parseInt(m[3], 10) : 0;
  if (beat < 1 || sub < 0 || sub >= clock.beatTicks) return null;
  const firstNumber = barNumber(clock, 0);
  const idx = barNo - firstNumber;
  let barTick: number;
  let beatsInBar: number;
  if (idx >= 0 && idx < clock.bars.length) {
    const bar = clock.bars[idx];
    barTick = bar.tick;
    beatsInBar = Math.max(1, Math.round(bar.ticks / clock.beatTicks));
  } else if (idx >= clock.bars.length) {
    const last = clock.bars[clock.bars.length - 1];
    barTick = last.tick + last.ticks + (idx - clock.bars.length) * clock.barTicks;
    beatsInBar = clock.barTicks / clock.beatTicks;
  } else {
    return null;
  }
  if (beat > beatsInBar) return null;
  return clock.map.tickToSeconds(barTick + (beat - 1) * clock.beatTicks + sub);
}

/** Parse a length typed in the given format, measured from `start`. Returns seconds or null. */
export function parseLength(text: string, format: TimeFormatId, clock: MusicalClock | null, start: number): number | null {
  const s = text.trim();
  if (format !== 'bars' || !clock || s.includes(':')) {
    const v = parseTime(s);
    return v === null || v < 0 ? null : v;
  }
  const m = BARS_RE.exec(s);
  if (!m) return null;
  const bars = parseInt(m[1], 10);
  const beats = m[2] !== undefined ? parseInt(m[2], 10) : 0;
  const sub = m[3] !== undefined ? parseInt(m[3], 10) : 0;
  if (bars < 0 || beats < 0 || sub < 0) return null;
  const startTick = clock.map.secondsToTick(start);
  const end = clock.map.tickToSeconds(startTick + bars * clock.barTicks + beats * clock.beatTicks + sub);
  return Math.max(0, end - start);
}

/** Example text for input placeholders/tooltips in a format. */
export function formatHint(format: TimeFormatId, clock: MusicalClock | null): string {
  return format === 'bars' && clock ? 'bar.beat.tick, e.g. 12.3.240' : 'm:ss.mmm, e.g. 1:23.456';
}
