import { describe, expect, it } from 'vitest';
import type { Bar, Score } from '../score/types';
import { formatPosition, musicalClock } from '../shell/timefmt';
import {
  barRulerTicks,
  decimalsForStep,
  displayBarNumber,
  formatRulerTime,
  formatTimecode,
  minorTimeStep,
  niceTimeStep,
  timeRulerTicks,
} from './ruler';

function bars(n: number, opts: { pickup?: boolean; t0?: number; bar?: number } = {}): Bar[] {
  const out: Bar[] = [];
  const barDur = opts.bar ?? 2;
  let t = opts.t0 ?? 0;
  let tick = 0;
  for (let i = 0; i < n; i++) {
    const pickup = !!opts.pickup && i === 0;
    const beats = pickup ? 2 : 4;
    const dur = pickup ? barDur / 2 : barDur;
    out.push({
      index: i,
      tick,
      ticks: beats * 480,
      start_s: t,
      end_s: t + dur,
      beats_s: Array.from({ length: beats }, (_, b) => t + (b * dur) / beats),
      pickup,
    });
    t += dur;
    tick += beats * 480;
  }
  return out;
}

describe('time steps', () => {
  it('picks nice major steps and evenly dividing minor steps', () => {
    expect(niceTimeStep(0.7)).toBe(1);
    expect(niceTimeStep(1)).toBe(1);
    expect(niceTimeStep(3)).toBe(5);
    expect(niceTimeStep(40)).toBe(60);
    expect(niceTimeStep(1e9)).toBe(3600);
    expect(minorTimeStep(10, 0.4)).toBe(0.5);
    expect(minorTimeStep(10, 1.5)).toBe(2);
    expect(minorTimeStep(60, 4)).toBe(5);
    expect(minorTimeStep(1, 2)).toBe(0);
    expect(minorTimeStep(15, 1)).toBe(1);
  });

  it('labels use as many decimals as the step needs', () => {
    expect(decimalsForStep(10)).toBe(0);
    expect(decimalsForStep(0.5)).toBe(1);
    expect(decimalsForStep(0.25)).toBe(2);
    expect(decimalsForStep(0.02)).toBe(2);
    expect(decimalsForStep(0.005)).toBe(3);
    expect(formatRulerTime(65, 5)).toBe('1:05');
    expect(formatRulerTime(65.5, 0.5)).toBe('1:05.5');
    expect(formatRulerTime(59.99999, 1)).toBe('1:00');
    expect(formatRulerTime(0.25, 0.25)).toBe('0:00.25');
  });
});

describe('timeRulerTicks', () => {
  it('labels majors at least the minimum distance apart, with unlabelled minors between', () => {
    const view = { start: 0, end: 180 };
    const ticks = timeRulerTicks(view, 1500, 72, 7);
    const majors = ticks.filter((t) => t.major);
    // 1500 px / 180 s = 8.33 px/s: 72 px needs >= 8.6 s -> 10 s steps.
    expect(majors.slice(0, 4).map((t) => t.label)).toEqual(['0:00', '0:10', '0:20', '0:30']);
    expect(majors.every((t) => t.label !== null)).toBe(true);
    const minors = ticks.filter((t) => !t.major);
    expect(minors.every((t) => t.label === null)).toBe(true);
    // Minor step: smallest divisor of 10 s that is >= 7 px (0.84 s) -> 1 s.
    expect(minors[0].t).toBe(1);
  });

  it('zooms down to milliseconds', () => {
    const ticks = timeRulerTicks({ start: 61.2, end: 61.4 }, 1000);
    const labels = ticks.filter((t) => t.major).map((t) => t.label);
    expect(labels[0]).toMatch(/^1:01\.\d{2,3}$/);
  });

  it('returns nothing for an empty view', () => {
    expect(timeRulerTicks({ start: 5, end: 5 }, 100)).toEqual([]);
  });
});

describe('barRulerTicks', () => {
  it('labels every bar and beats when zoomed in', () => {
    const b = bars(8);
    const ticks = barRulerTicks(b, { start: 0, end: 4 }, 1000);
    expect(ticks.filter((t) => t.major).map((t) => t.label)).toEqual(['1', '2', '3']);
    expect(ticks.filter((t) => !t.major && t.label).map((t) => t.label)).toContain('1.2');
  });

  it('thins bar labels to 1, 1+n, 1+2n… when zoomed out', () => {
    const b = bars(100);
    const ticks = barRulerTicks(b, { start: 0, end: 200 }, 400);
    // 4 px per bar -> labels every 16 bars (64 px; 8 bars would be 32 px < 44).
    expect(ticks.filter((t) => t.major).map((t) => t.label)).toEqual(['1', '17', '33', '49', '65', '81', '97']);
  });

  it('numbers a pickup bar 0', () => {
    const b = bars(4, { pickup: true });
    expect(displayBarNumber(b[0], true)).toBe(0);
    expect(displayBarNumber(b[1], true)).toBe(1);
    const ticks = barRulerTicks(b, { start: 0, end: 2.9 }, 1000);
    expect(ticks.filter((t) => t.major).map((t) => t.label)).toEqual(['0', '1']);
  });
});

describe('formatTimecode', () => {
  const scoreOf = (b: Bar[]) => ({ bars: b, ppq: 480, time_signature: { numerator: 4, denominator: 4 } }) as unknown as Score;

  it('formats clock time and bar.beat.tick', () => {
    const clock = musicalClock(scoreOf(bars(10, { t0: 1 })));
    expect(formatTimecode(61.5, 'time', clock)).toBe('1:01.500');
    // Bar 3 starts at 1 + 2 * 2 = 5 s; 5.75 s is half way through beat 2.
    expect(formatTimecode(5.75, 'bars', clock)).toBe('3.2.240');
    expect(formatTimecode(1, 'bars', clock)).toBe('1.1.000');
    // No score: falls back to clock time.
    expect(formatTimecode(5.75, 'bars', null)).toBe('0:05.750');
    expect(formatTimecode(-1, 'time', null)).toBe('0:00.000');
    expect(formatTimecode(Number.NaN, 'time', null)).toBe('0:00.000');
  });

  it('carries a millisecond that rounds up into the seconds and minutes', () => {
    // Formatting the fraction on its own would read "0:05.000" here.
    expect(formatTimecode(5.9996, 'time', null)).toBe('0:06.000');
    expect(formatTimecode(59.99951, 'time', null)).toBe('1:00.000');
    expect(formatTimecode(5.9994, 'time', null)).toBe('0:05.999');
  });

  it('reads exactly like the Selection/View panel in bars, pickup and past the last bar included', () => {
    for (const b of [bars(10, { t0: 1 }), bars(6, { pickup: true, t0: 0.4 })]) {
      const clock = musicalClock(scoreOf(b))!;
      const end = b[b.length - 1].end_s;
      for (let t = 0; t <= end + 5; t += 0.137) {
        expect(formatTimecode(t, 'bars', clock), `t=${t}`).toBe(formatPosition(t, 'bars', clock));
      }
      // At the very end the count moves on to the next bar instead of sticking at x.4.479.
      expect(formatTimecode(end, 'bars', clock)).toMatch(/\.1\.000$/);
    }
    const pickup = musicalClock(scoreOf(bars(6, { pickup: true, t0: 0.4 })))!;
    expect(formatTimecode(0.4, 'bars', pickup)).toBe('0.1.000');
  });
});
