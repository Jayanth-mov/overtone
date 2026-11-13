import { describe, expect, it } from 'vitest';
import { formatHz, fracToFreq, freqToFrac, hzTicks, tileSpan, visibleTiles } from './spectrogram';
import { encodePng, spectrogramFor } from './testing/demoSong';

const LOG = { f_min: 20, f_max: 20000, scale: 'log' as const };
const MEL = { f_min: 0, f_max: 11025, scale: 'mel' as const };
const LIN = { f_min: 0, f_max: 8000, scale: 'linear' as const };

describe('frequency scale', () => {
  it('maps f_min to the bottom and f_max to the top for every scale', () => {
    for (const m of [LOG, MEL, LIN]) {
      expect(freqToFrac(m.f_min, m)).toBeCloseTo(0, 9);
      expect(freqToFrac(m.f_max, m)).toBeCloseTo(1, 9);
    }
  });

  it('is invertible', () => {
    for (const m of [LOG, MEL, LIN]) {
      for (const f of [50, 440, 1000, 5000]) expect(fracToFreq(freqToFrac(f, m), m)).toBeCloseTo(f, 6);
    }
  });

  it('spaces octaves evenly on a log scale', () => {
    const a = freqToFrac(100, LOG);
    const b = freqToFrac(200, LOG);
    const c = freqToFrac(400, LOG);
    expect(b - a).toBeCloseTo(c - b, 9);
    // 20 Hz .. 20 kHz is ~10 octaves, half way is ~632 Hz.
    expect(fracToFreq(0.5, LOG)).toBeCloseTo(632.46, 1);
  });

  it('formats labels compactly', () => {
    expect(formatHz(50)).toBe('50');
    expect(formatHz(1000)).toBe('1k');
    expect(formatHz(2500)).toBe('2.5k');
    expect(formatHz(16000)).toBe('16k');
  });
});

describe('hzTicks', () => {
  it('prefers round values and keeps labels apart', () => {
    const ticks = hzTicks(LOG, 300, 16);
    const labels = ticks.map((t) => t.label);
    expect(labels).toContain('1k');
    expect(labels).toContain('100');
    expect(labels).toContain('10k');
    for (let i = 1; i < ticks.length; i++) expect(ticks[i].y - ticks[i - 1].y).toBeGreaterThanOrEqual(16);
    // Sorted top (high) to bottom (low).
    expect(ticks[0].hz).toBeGreaterThan(ticks[ticks.length - 1].hz);
  });

  it('thins out on a short band and works for linear scales', () => {
    expect(hzTicks(LOG, 60, 16).length).toBeLessThanOrEqual(4);
    const lin = hzTicks(LIN, 200, 16);
    expect(lin.length).toBeGreaterThan(2);
    for (let i = 1; i < lin.length; i++) expect(lin[i].y - lin[i - 1].y).toBeGreaterThanOrEqual(16);
    expect(hzTicks(LOG, 0)).toEqual([]);
  });
});

describe('tiles', () => {
  const meta = { px_per_second: 40, tile_width: 512, tiles: 15 };

  it('finds the tiles a view needs', () => {
    expect(visibleTiles(meta, { start: 0, end: 10 })).toEqual([0, 0]); // 400 px
    expect(visibleTiles(meta, { start: 12, end: 13 })).toEqual([0, 1]); // 480..520 px
    expect(visibleTiles(meta, { start: 25.6, end: 38.4 })).toEqual([2, 2]); // exactly tile 2
    expect(visibleTiles(meta, { start: 0, end: 1000 })).toEqual([0, 14]); // clamped
    expect(visibleTiles({ ...meta, tiles: 0 }, { start: 0, end: 10 })).toEqual([0, -1]);
  });

  it('computes a tile time span from its real width (last tile may be narrower)', () => {
    const a = tileSpan(meta, 2, 512);
    expect(a.start).toBeCloseTo(25.6, 9);
    expect(a.end).toBeCloseTo(38.4, 9);
    const last = tileSpan(meta, 14, 128);
    expect(last.start).toBeCloseTo(179.2, 9);
    expect(last.end).toBeCloseTo(182.4, 9);
  });
});

describe('mock spectrogram + PNG encoder', () => {
  it('renders a pure tone as a bright row at the right height', () => {
    const rate = 8000;
    const n = rate * 2;
    const tone = new Float32Array(n);
    for (let i = 0; i < n; i++) tone[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / rate);
    const spec = spectrogramFor(tone, rate, { pxPerSecond: 20, height: 64, tileWidth: 16, fMin: 50, fMax: 4000, fftSize: 512 });
    expect(spec.meta.tiles).toBe(Math.ceil(40 / 16));
    expect(spec.tiles[spec.tiles.length - 1].width).toBe(40 - 32);
    // Brightest row of the middle column should sit at 1 kHz on the log scale.
    const t = spec.tiles[1];
    let best = -1;
    let bestRow = -1;
    for (let r = 0; r < t.height; r++) {
      const o = (r * t.width + 4) * 3;
      const lum = t.rgb[o] + t.rgb[o + 1] + t.rgb[o + 2];
      if (lum > best) {
        best = lum;
        bestRow = r;
      }
    }
    const expectedRow = (1 - freqToFrac(1000, spec.meta)) * t.height;
    expect(Math.abs(bestRow - expectedRow)).toBeLessThanOrEqual(2);
  });

  it('writes a structurally valid PNG', () => {
    const png = encodePng(2, 1, Uint8Array.from([255, 0, 0, 0, 0, 255]), (d) => d);
    expect(Array.from(png.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(String.fromCharCode(...png.subarray(12, 16))).toBe('IHDR');
    const view = new DataView(png.buffer);
    expect(view.getUint32(16)).toBe(2);
    expect(view.getUint32(20)).toBe(1);
    expect(String.fromCharCode(...png.subarray(png.length - 8, png.length - 4))).toBe('IEND');
  });
});
