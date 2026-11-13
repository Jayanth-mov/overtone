import { afterEach, describe, expect, it } from 'vitest';
import { BEST_MIN_JUDGED, getBest, getCalibration, recordBest, setCalibration } from '../storage';
import { computeResults, formatPercent, HISTOGRAM, timingStats, type JudgedItem } from './results';

const sections = [
  { index: 0, label: 'Verse', start: 0, end: 10 },
  { index: 1, label: 'Chorus', start: 10, end: 20 },
];

function items(n: number, hitEvery: number, offset = 0, timing = 0): JudgedItem[] {
  return Array.from({ length: n }, (_, i) => ({
    start: offset + i,
    status: i % hitEvery === 0 ? 'hit' : 'miss',
    timingMs: i % hitEvery === 0 ? timing + (i % 3) - 1 : null,
  }));
}

describe('computeResults', () => {
  it('aggregates overall and per-section accuracy, counting wrong/extra notes as errors', () => {
    const r = computeResults({
      mode: 'piano',
      songId: 's',
      items: [...items(10, 1, 0, 5), ...items(10, 2, 10, 5), { start: 15, status: 'unscored', timingMs: null }, { start: 19, status: 'pending', timingMs: null }],
      errors: [{ song: 3 }, { song: 12 }],
      sections,
      startedAt: 0,
      endedAt: 90_000,
      counts: [],
      settingsLabel: 'Both hands',
    });
    expect(r.judged).toBe(20);
    expect(r.hits).toBe(15);
    expect(r.errors).toBe(2);
    expect(r.accuracy).toBeCloseTo(15 / 22, 9);
    expect(r.total).toBe(21); // unscored excluded, pending included
    expect(r.coverage).toBeCloseTo(20 / 21, 9);
    expect(r.durationSec).toBe(90);
    expect(r.sections.map((s) => [s.judged, s.hits, s.errors])).toEqual([
      [10, 10, 1],
      [10, 5, 1],
    ]);
    expect(r.sections[0].accuracy).toBeCloseTo(10 / 11, 9);
  });

  it('suggests a MIDI trim only for a consistent offset', () => {
    const base = { mode: 'piano' as const, songId: 's', sections, startedAt: 0, endedAt: 1, counts: [], settingsLabel: '' };
    const late = computeResults({ ...base, items: items(12, 1, 0, 25) });
    expect(late.suggestedTrimMs).toBe(25);
    const fine = computeResults({ ...base, items: items(12, 1, 0, 4) });
    expect(fine.suggestedTrimMs).toBeNull();
    const sloppy = computeResults({
      ...base,
      items: Array.from({ length: 12 }, (_, i) => ({ start: i, status: 'hit' as const, timingMs: i % 2 ? 90 : -60 })),
    });
    expect(sloppy.suggestedTrimMs).toBeNull();
    const sing = computeResults({ ...base, mode: 'sing', items: items(12, 1, 0, 25) });
    expect(sing.suggestedTrimMs).toBeNull();
  });
});

describe('timingStats', () => {
  it('bins early and late values and clamps outliers into the end bins', () => {
    const t = timingStats([-200, -30, -5, 0, 12, 45, 500], HISTOGRAM.piano);
    expect(t.bins.reduce((a, b) => a + b, 0)).toBe(7);
    expect(t.bins[0]).toBe(1); // -200 clamped
    expect(t.bins[t.bins.length - 1]).toBe(1); // 500 clamped
    expect(t.onTime).toBe(4);
    expect(t.early).toBe(1);
    expect(t.late).toBe(2);
    expect(t.medianMs).toBe(0);
  });
  it('is empty without values', () => {
    const t = timingStats([], HISTOGRAM.sing);
    expect(t.n).toBe(0);
    expect(t.meanMs).toBeNull();
    expect(formatPercent(null)).toBe('—');
    expect(formatPercent(0.666)).toBe('67%');
  });
});

describe('best scores and calibration storage', () => {
  afterEach(() => localStorage.clear());

  /** A finished take with the given overall and per-section figures. */
  const take = (accuracy: number, judged: number, coverage: number, sectionAcc: (number | null)[]) => ({
    ...computeResults({ mode: 'sing', songId: 'song-1', items: [], sections, startedAt: 0, endedAt: 1, counts: [], settingsLabel: 'Normal' }),
    accuracy,
    judged,
    total: 20,
    coverage,
    sections: sections.map((s, i) => ({ ...s, total: 10, judged: sectionAcc[i] === null ? 0 : 10, hits: 0, errors: 0, accuracy: sectionAcc[i] })),
  });

  it('keeps the best overall score of takes that covered enough of the song', () => {
    const first = recordBest(take(0.7, 18, 0.9, [0.8, 0.6]));
    expect(first.newOverall).toBe(true);
    expect(getBest('song-1', 'sing').overall?.accuracy).toBe(0.7);
    // A great score on a short excerpt does not count for the song…
    const excerpt = recordBest(take(1, BEST_MIN_JUDGED - 1, 0.2, [1, null]));
    expect(excerpt.newOverall).toBe(false);
    expect(getBest('song-1', 'sing').overall?.accuracy).toBe(0.7);
    // …but it does count for its section.
    expect(excerpt.newSections).toEqual([0]);
    expect(getBest('song-1', 'sing').sections['0'].accuracy).toBe(1);
    // A worse full take changes nothing; a better one replaces the best.
    expect(recordBest(take(0.6, 18, 0.9, [0.5, 0.7])).newOverall).toBe(false);
    const better = recordBest(take(0.85, 18, 0.9, [0.9, 0.8]));
    expect(better.newOverall).toBe(true);
    expect(better.previous?.accuracy).toBe(0.7);
    expect(getBest('song-1', 'sing').sections['1'].accuracy).toBe(0.8);
    // Bests are per mode.
    expect(getBest('song-1', 'piano').overall).toBeNull();
  });

  it('stores calibration per input device', () => {
    const rec = { roundTripMs: 84.2, spreadMs: 0.8, engineOutputMs: 30, sampleRate: 48000, measuredAt: '2026-11-12T10:00:00Z', label: 'Mic' };
    setCalibration('dev-a', rec);
    expect(getCalibration('dev-a')).toEqual(rec);
    expect(getCalibration('dev-b')).toBeNull();
    setCalibration(null, { ...rec, roundTripMs: 120 });
    expect(getCalibration('default')?.roundTripMs).toBe(120);
    setCalibration('dev-a', null);
    expect(getCalibration('dev-a')).toBeNull();
  });

  it('survives corrupt storage', () => {
    localStorage.setItem('overtone.practice.best.v1', '{not json');
    expect(getBest('x', 'sing')).toEqual({ overall: null, sections: {} });
  });
});
