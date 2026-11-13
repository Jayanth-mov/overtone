/**
 * Time ruler ticks and timecode text, in clock time (m:ss.d) or bars:beats.
 *
 * Bars:beats come from the score's bar list (its tempo map, src/score/timemap.ts),
 * so the ruler follows tempo changes exactly. Without a score the ruler and
 * timecode fall back to clock time.
 */
import type { Bar } from '../score/types';
import { formatTime } from '../score/timemap';
import { formatPosition, type MusicalClock } from '../shell/timefmt';
import type { TimeView } from './coords';

export interface RulerTick {
  /** Song seconds. */
  t: number;
  major: boolean;
  label: string | null;
}

const TIME_STEPS = [
  0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600,
];

/** Smallest "nice" step (seconds) that is at least `minSeconds`. */
export function niceTimeStep(minSeconds: number): number {
  for (const s of TIME_STEPS) if (s >= minSeconds - 1e-12) return s;
  return TIME_STEPS[TIME_STEPS.length - 1];
}

/** Smallest nice step that divides `major` evenly and is at least `minSeconds`; 0 if none. */
export function minorTimeStep(major: number, minSeconds: number): number {
  for (const s of TIME_STEPS) {
    if (s >= major) break;
    const ratio = major / s;
    if (Math.abs(ratio - Math.round(ratio)) > 1e-6) continue;
    if (s >= minSeconds - 1e-12) return s;
  }
  return 0;
}

/** Decimal places a ruler label needs for a given major step. */
export function decimalsForStep(step: number): number {
  if (step >= 1 - 1e-9) return 0;
  if (step >= 0.1 - 1e-9) return step === 0.25 ? 2 : 1;
  if (step >= 0.01 - 1e-9) return 2;
  return 3;
}

/** Ruler label for clock time: "1:05", "1:05.5", "0:00.250". */
export function formatRulerTime(t: number, step: number): string {
  const decimals = decimalsForStep(step);
  // Round first so 59.9999 becomes 1:00, not 0:60.
  const rounded = Math.round(t * 10 ** decimals) / 10 ** decimals;
  return formatTime(rounded, decimals);
}

/**
 * Clock-time ticks for a view drawn `width` px wide. Major ticks carry labels and
 * are at least `minLabelPx` apart; minor ticks are at least `minMinorPx` apart.
 */
export function timeRulerTicks(view: TimeView, width: number, minLabelPx = 72, minMinorPx = 7): RulerTick[] {
  const span = view.end - view.start;
  if (!(span > 0) || !(width > 0)) return [];
  const pps = width / span;
  const major = niceTimeStep(minLabelPx / pps);
  const minor = minorTimeStep(major, minMinorPx / pps);
  const ticks: RulerTick[] = [];
  const step = minor > 0 ? minor : major;
  const ratio = Math.round(major / step);
  const first = Math.floor(view.start / step);
  const last = Math.ceil(view.end / step);
  // Guard against pathological inputs producing huge loops.
  if (last - first > 20000) return [];
  for (let k = first; k <= last; k++) {
    const t = k * step;
    if (t < view.start - step || t > view.end + step || t < 0) continue;
    const isMajor = ((k % ratio) + ratio) % ratio === 0;
    ticks.push({ t, major: isMajor, label: isMajor ? formatRulerTime(t, major) : null });
  }
  return ticks;
}

/** 1-based bar number shown to the user ("0" for a pickup bar). */
export function displayBarNumber(bar: Bar, hasPickup: boolean): number {
  return hasPickup ? bar.index : bar.index + 1;
}

const BAR_LABEL_STEPS = [1, 2, 4, 8, 16, 32, 64, 128, 256];

/** First bar whose end lies after `t` (bars sorted by start). */
export function firstBarEndingAfter(bars: Bar[], t: number): number {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].end_s <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Bars:beats ticks. Bars are labelled every 1, 2, 4… bars so labels stay
 * `minLabelPx` apart; beats get minor ticks when there is room, and their own
 * "bar.beat" labels when zoomed in far enough.
 */
export function barRulerTicks(
  bars: Bar[],
  view: TimeView,
  width: number,
  minLabelPx = 44,
  minMinorPx = 6,
  beatLabelPx = 56,
): RulerTick[] {
  const span = view.end - view.start;
  if (!(span > 0) || !(width > 0) || bars.length === 0) return [];
  const pps = width / span;
  const hasPickup = bars[0].pickup;
  const i0 = firstBarEndingAfter(bars, view.start);
  if (i0 >= bars.length) return [];
  // Typical bar length near the view, for spacing decisions.
  const probe = bars.slice(i0, Math.min(bars.length, i0 + 8)).filter((b) => !b.pickup);
  const barSec = probe.length ? probe.reduce((s, b) => s + (b.end_s - b.start_s), 0) / probe.length : bars[i0].end_s - bars[i0].start_s;
  const barPx = barSec * pps;
  const every = BAR_LABEL_STEPS.find((n) => n * barPx >= minLabelPx) ?? BAR_LABEL_STEPS[BAR_LABEL_STEPS.length - 1];
  const beatsPerBar = Math.max(1, probe[0]?.beats_s.length ?? bars[i0].beats_s.length);
  const beatPx = barPx / beatsPerBar;
  const showBeats = beatPx >= minMinorPx;
  const labelBeats = every === 1 && beatPx >= beatLabelPx;
  const showUnlabelledBars = barPx >= minMinorPx;

  const ticks: RulerTick[] = [];
  for (let i = i0; i < bars.length; i++) {
    const bar = bars[i];
    if (bar.start_s > view.end) break;
    const num = displayBarNumber(bar, hasPickup);
    // Label bars 1, 1+n, 1+2n… like a DAW (a pickup bar "0" only when every bar is labelled).
    const labelled = every === 1 || (num >= 1 && (num - 1) % every === 0);
    if (labelled) ticks.push({ t: bar.start_s, major: true, label: String(num) });
    else if (showUnlabelledBars) ticks.push({ t: bar.start_s, major: false, label: null });
    if (showBeats) {
      for (let b = 1; b < bar.beats_s.length; b++) {
        ticks.push({ t: bar.beats_s[b], major: false, label: labelBeats ? `${num}.${b + 1}` : null });
      }
    }
  }
  return ticks;
}

/**
 * The big transport timecode. Clock time: "m:ss.mmm". Bars: "bar.beat.tick"
 * (ticks within the beat), formatted by the same function as the
 * Selection/View panel (shell/timefmt.formatPosition) so the two always agree,
 * including a pickup bar "0" and positions past the last bar line.
 * Without a musical clock (no score yet) both formats show clock time.
 */
export function formatTimecode(t: number, format: 'time' | 'bars', clock: MusicalClock | null): string {
  const s = Number.isFinite(t) ? Math.max(0, t) : 0;
  if (format === 'bars' && clock) return formatPosition(s, 'bars', clock);
  return formatTime(s, 3);
}
