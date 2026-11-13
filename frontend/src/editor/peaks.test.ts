import { describe, expect, it } from 'vitest';
import { decodePeaks } from '../api/client';
import { peaksFor } from './testing/demoSong';
import { buildPeakData, chooseLevel, computeColumns, downsampleLevel, MONO, PEAK_SCALE, type PeakData } from './peaks';

/** Deterministic pseudo-random int8 [min, max] pairs. */
function randomPeaks(bins: number, channels: number, seed = 1): Int8Array {
  let s = seed;
  const next = () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
  const out = new Int8Array(bins * channels * 2);
  for (let i = 0; i < bins * channels; i++) {
    const a = Math.round(next() * 254 - 127);
    const b = Math.round(next() * 254 - 127);
    out[i * 2] = Math.min(a, b);
    out[i * 2 + 1] = Math.max(a, b);
  }
  return out;
}

function make(bins: number, channels: number, spb = 256, rate = 44100): PeakData {
  return buildPeakData({ sample_rate: rate, samples_per_bin: spb, channels, length: bins }, randomPeaks(bins, channels));
}

/** Brute-force min/max of base bins [b0, b1) for a channel (or MONO). */
function brute(pd: PeakData, ch: number, b0: number, b1: number): [number, number] {
  const base = pd.levels[0];
  let mn = 127;
  let mx = -128;
  for (let b = Math.max(0, b0); b < Math.min(base.length, b1); b++) {
    for (let c = 0; c < pd.channels; c++) {
      if (ch !== MONO && c !== ch) continue;
      const i = (b * pd.channels + c) * 2;
      mn = Math.min(mn, base.data[i]);
      mx = Math.max(mx, base.data[i + 1]);
    }
  }
  return [Math.max(-1, Math.min(1, mn / PEAK_SCALE)), Math.max(-1, Math.min(1, mx / PEAK_SCALE))];
}

describe('peak pyramid', () => {
  it('halves the bin count per level and keeps exact min/max', () => {
    const pd = make(10_000, 2);
    expect(pd.levels[0].length).toBe(10_000);
    for (let l = 1; l < pd.levels.length; l++) {
      const prev = pd.levels[l - 1];
      const cur = pd.levels[l];
      expect(cur.length).toBe(Math.ceil(prev.length / 2));
      expect(cur.samplesPerBin).toBe(prev.samplesPerBin * 2);
      for (let b = 0; b < cur.length; b += 97) {
        for (let c = 0; c < 2; c++) {
          const o = (b * 2 + c) * 2;
          const i0 = (2 * b * 2 + c) * 2;
          const i1 = (Math.min(2 * b + 1, prev.length - 1) * 2 + c) * 2;
          expect(cur.data[o]).toBe(Math.min(prev.data[i0], prev.data[i1]));
          expect(cur.data[o + 1]).toBe(Math.max(prev.data[i0 + 1], prev.data[i1 + 1]));
        }
      }
    }
    expect(pd.levels[pd.levels.length - 1].length).toBeLessThanOrEqual(256);
    expect(pd.duration).toBeCloseTo((10_000 * 256) / 44100, 9);
  });

  it('handles an odd bin count (last bin pairs with itself)', () => {
    const level = { samplesPerBin: 1, length: 3, data: Int8Array.from([-1, 1, -5, 5, -9, 9]) };
    const down = downsampleLevel(level, 1);
    expect(Array.from(down.data)).toEqual([-5, 5, -9, 9]);
  });

  it('trusts the bytes when the header claims more bins than were sent', () => {
    const pd = buildPeakData({ sample_rate: 44100, samples_per_bin: 512, channels: 2, length: 1000 }, randomPeaks(10, 2));
    expect(pd.levels[0].length).toBe(10);
  });

  it('chooses the coarsest level with at least one bin per pixel', () => {
    const pd = make(100_000, 1);
    expect(chooseLevel(pd, 100)).toBe(0); // zoomed in past the base resolution
    expect(chooseLevel(pd, 256)).toBe(0);
    expect(chooseLevel(pd, 511)).toBe(0);
    expect(chooseLevel(pd, 512)).toBe(1);
    expect(chooseLevel(pd, 4096)).toBe(4);
    expect(chooseLevel(pd, 1e12)).toBe(pd.levels.length - 1);
  });
});

describe('computeColumns', () => {
  const pd = make(20_000, 2);
  const binSec = 256 / 44100;

  it('matches a brute-force min/max when columns are whole numbers of base bins', () => {
    const n = 300;
    const min = new Float32Array(n);
    const max = new Float32Array(n);
    for (const binsPerCol of [1, 3, 8]) {
      const t0 = 123.5 * binSec; // half a bin in, so no column edge falls exactly on a bin edge
      computeColumns(pd, 1, t0, binsPerCol * binSec, n, min, max);
      for (let i = 0; i < n; i += 7) {
        // Level choice may aggregate pairs of bins; compare against the bins the level covers.
        const level = pd.levels[chooseLevel(pd, binsPerCol * 256)];
        const ratio = level.samplesPerBin / 256;
        const b0 = Math.floor((123.5 + i * binsPerCol) / ratio) * ratio;
        const b1 = Math.max(b0 + ratio, Math.floor((123.5 + (i + 1) * binsPerCol) / ratio) * ratio);
        const [mn, mx] = brute(pd, 1, b0, b1);
        expect(min[i]).toBeCloseTo(mn, 6);
        expect(max[i]).toBeCloseTo(mx, 6);
      }
    }
  });

  it('never loses a peak when zoomed out: every column covers its bins', () => {
    const n = 64;
    const min = new Float32Array(n);
    const max = new Float32Array(n);
    computeColumns(pd, MONO, 0, pd.duration / n, n, min, max);
    const [allMin, allMax] = brute(pd, MONO, 0, pd.levels[0].length);
    expect(Math.min(...min)).toBeCloseTo(allMin, 6);
    expect(Math.max(...max)).toBeCloseTo(allMax, 6);
  });

  it('interpolates smoothly between bins when zoomed in past the base level', () => {
    const level0 = { sample_rate: 1000, samples_per_bin: 10, channels: 1, length: 2 };
    const data = Int8Array.from([-128, 0, 0, 127]); // bin0: [-1, 0], bin1: [0, 127/128]
    const p = buildPeakData(level0, data);
    const n = 20;
    const min = new Float32Array(n);
    const max = new Float32Array(n);
    // 20 columns over 0.02 s (two 10 ms bins): 1 ms per column.
    computeColumns(p, 0, 0, 0.001, n, min, max);
    // Up to the first bin centre it holds bin 0, after the second centre bin 1, linear between.
    expect(max[0]).toBeCloseTo(0, 6);
    expect(max[19]).toBeCloseTo(127 / PEAK_SCALE, 6);
    expect(max[10]).toBeGreaterThan(max[9]);
    for (let i = 1; i < n; i++) expect(max[i]).toBeGreaterThanOrEqual(max[i - 1] - 1e-9);
    for (let i = 0; i < n; i++) expect(min[i]).toBeLessThanOrEqual(max[i]);
  });

  it('marks columns outside the audio as NaN', () => {
    const n = 10;
    const min = new Float32Array(n);
    const max = new Float32Array(n);
    computeColumns(pd, 0, pd.duration - 5 * binSec * 4, binSec * 4, n, min, max);
    expect(Number.isNaN(max[4])).toBe(false);
    expect(Number.isNaN(max[6])).toBe(true);
    computeColumns(pd, 0, -10, 1, n, min, max);
    expect(Number.isNaN(max[0])).toBe(true);
  });
});

describe('backend payload round trip', () => {
  it('decodes bin-major, channel-minor int8 pairs from base64', () => {
    // Left: a ramp up; right: silence.
    const n = 44100;
    const left = new Float32Array(n);
    const right = new Float32Array(n);
    for (let i = 0; i < n; i++) left[i] = i / n;
    const resp = peaksFor([left, right], 44100, 441, 44100);
    expect(resp.length).toBe(100);
    expect(resp.channels).toBe(2);
    const pd = buildPeakData(resp, decodePeaks(resp));
    const min = new Float32Array(1);
    const max = new Float32Array(1);
    // Last bin of the left channel is near full scale; right is silent.
    computeColumns(pd, 0, 0.99, 0.01, 1, min, max);
    expect(max[0]).toBeGreaterThan(0.98);
    computeColumns(pd, 1, 0.99, 0.01, 1, min, max);
    expect(max[0]).toBe(0);
    expect(min[0]).toBe(0);
  });
});
