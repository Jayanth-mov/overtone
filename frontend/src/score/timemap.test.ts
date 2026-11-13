import { describe, expect, it } from 'vitest';
import { buildTimeMap, formatTime } from './timemap';
import type { Bar } from './types';

/** 4/4 at 120 BPM (0.5 s per beat), two bars starting at 1.0 s. */
function bars120(): Bar[] {
  const beat = 0.5;
  return [0, 1].map((i) => {
    const start = 1 + i * 4 * beat;
    return {
      index: i,
      tick: i * 1920,
      ticks: 1920,
      start_s: start,
      end_s: start + 4 * beat,
      beats_s: [0, 1, 2, 3].map((b) => start + b * beat),
      pickup: false,
    };
  });
}

describe('buildTimeMap', () => {
  const tm = buildTimeMap({ bars: bars120(), ppq: 480, time_signature: { numerator: 4, denominator: 4 } });

  it('maps beats exactly', () => {
    expect(tm.tickToSeconds(0)).toBeCloseTo(1.0);
    expect(tm.tickToSeconds(480)).toBeCloseTo(1.5);
    expect(tm.tickToSeconds(1920)).toBeCloseTo(3.0);
    expect(tm.tickToSeconds(3840)).toBeCloseTo(5.0);
  });

  it('interpolates within beats and inverts', () => {
    expect(tm.tickToSeconds(240)).toBeCloseTo(1.25);
    for (const t of [0, 100, 777, 1920, 2500, 3839]) {
      expect(tm.secondsToTick(tm.tickToSeconds(t))).toBeCloseTo(t, 6);
    }
  });

  it('extrapolates outside the grid with the edge tempo', () => {
    expect(tm.tickToSeconds(-480)).toBeCloseTo(0.5);
    expect(tm.secondsToTick(6.0)).toBeCloseTo(3840 + 960);
  });

  it('finds bars and beat positions', () => {
    expect(tm.barAtSeconds(0.2)).toBe(0);
    expect(tm.barAtSeconds(3.01)).toBe(1);
    expect(tm.positionAtSeconds(3.75)).toEqual({ bar: 1, beat: 1, fraction: expect.closeTo(0.5, 5) });
    expect(tm.formatBarsBeats(3.75)).toBe('2.2');
  });

  it('handles an empty score', () => {
    const empty = buildTimeMap({ bars: [], ppq: 480, time_signature: { numerator: 4, denominator: 4 } });
    expect(empty.tickToSeconds(480)).toBeCloseTo(0.5);
    expect(empty.totalTicks).toBe(0);
  });
});

describe('formatTime', () => {
  it('formats minutes and seconds', () => {
    expect(formatTime(0)).toBe('0:00.000');
    expect(formatTime(61.5, 1)).toBe('1:01.5');
    expect(formatTime(184.25, 2)).toBe('3:04.25');
  });

  it('carries a fraction that rounds up into the seconds and minutes', () => {
    expect(formatTime(5.9996, 3)).toBe('0:06.000');
    expect(formatTime(59.9996, 3)).toBe('1:00.000');
    expect(formatTime(119.96, 1)).toBe('2:00.0');
    expect(formatTime(5.9994, 3)).toBe('0:05.999');
    expect(formatTime(3599.9999, 3)).toBe('60:00.000');
  });

  it('rounds to whole seconds without decimals', () => {
    expect(formatTime(59.6, 0)).toBe('1:00');
    expect(formatTime(59.4, 0)).toBe('0:59');
  });

  it('signs negative times, but not ones that round to zero', () => {
    expect(formatTime(-1.25, 2)).toBe('-0:01.25');
    expect(formatTime(-0.0001, 3)).toBe('0:00.000');
  });

  it('shows zero for non-finite input', () => {
    expect(formatTime(Number.NaN)).toBe('0:00.000');
    expect(formatTime(Number.POSITIVE_INFINITY, 1)).toBe('0:00.0');
  });
});
