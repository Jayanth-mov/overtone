/**
 * Waveform peaks: level-of-detail pyramid and per-pixel-column min/max.
 *
 * The backend sends `{sample_rate, samples_per_bin, channels, length, data}`
 * where `data` decodes (api `decodePeaks`) to int8 [min, max] pairs, bin-major
 * and channel-minor: the pair for bin b, channel c starts at (b * channels + c) * 2.
 *
 * Drawing a zoomed-out view straight from the base level would touch millions
 * of bins per frame, so we derive coarser levels (each halves the bin count)
 * and pick the coarsest level that still has at least one bin per pixel column.
 * When zoomed in past the base resolution, columns are interpolated between bin
 * centres so the envelope stays smooth instead of turning into steps.
 */
import type { PeaksResponse } from '../score/types';

export interface PeakLevel {
  /** Audio samples summarised by one bin at this level. */
  samplesPerBin: number;
  /** Number of bins. */
  length: number;
  /** int8 [min, max] pairs, bin-major, channel-minor. */
  data: Int8Array;
}

export interface PeakData {
  sampleRate: number;
  channels: number;
  /** Seconds covered by the bins. */
  duration: number;
  /** levels[0] is the backend's resolution; each next level has half the bins. */
  levels: PeakLevel[];
}

/** Combine all channels into one envelope (min of mins, max of maxes). */
export const MONO = -1;

/** int8 peak value of a full-scale sample (backend: sample × 128, rounded outward, clipped). */
export const PEAK_SCALE = 128;

/** Stop building coarser levels below this many bins. */
const MIN_LEVEL_BINS = 256;

/** Halve a level: bin i of the result covers bins 2i and 2i+1. */
export function downsampleLevel(level: PeakLevel, channels: number): PeakLevel {
  const n = Math.ceil(level.length / 2);
  const out = new Int8Array(n * channels * 2);
  const src = level.data;
  for (let b = 0; b < n; b++) {
    const b0 = 2 * b;
    const b1 = Math.min(2 * b + 1, level.length - 1);
    for (let c = 0; c < channels; c++) {
      const i0 = (b0 * channels + c) * 2;
      const i1 = (b1 * channels + c) * 2;
      const o = (b * channels + c) * 2;
      out[o] = Math.min(src[i0], src[i1]);
      out[o + 1] = Math.max(src[i0 + 1], src[i1 + 1]);
    }
  }
  return { samplesPerBin: level.samplesPerBin * 2, length: n, data: out };
}

/** Build the LOD pyramid from a peaks payload and its decoded bytes. */
export function buildPeakData(
  meta: Pick<PeaksResponse, 'sample_rate' | 'samples_per_bin' | 'channels' | 'length'>,
  decoded: Int8Array,
): PeakData {
  const channels = Math.max(1, Math.floor(meta.channels));
  const spb = Math.max(1, meta.samples_per_bin);
  const sampleRate = meta.sample_rate > 0 ? meta.sample_rate : 44100;
  // Trust the bytes over the header if they disagree (truncated payloads).
  const length = Math.max(0, Math.min(Math.floor(meta.length), Math.floor(decoded.length / (channels * 2))));
  const base: PeakLevel = { samplesPerBin: spb, length, data: decoded.subarray(0, length * channels * 2) };
  const levels: PeakLevel[] = [base];
  let cur = base;
  while (cur.length > MIN_LEVEL_BINS) {
    cur = downsampleLevel(cur, channels);
    levels.push(cur);
  }
  return { sampleRate, channels, duration: (length * spb) / sampleRate, levels };
}

/**
 * Index of the coarsest level with at most `samplesPerPixel` samples per bin,
 * so every pixel column covers at least one whole bin. 0 when zoomed in past
 * the base resolution.
 */
export function chooseLevel(pd: PeakData, samplesPerPixel: number): number {
  let best = 0;
  for (let i = 1; i < pd.levels.length; i++) {
    if (pd.levels[i].samplesPerBin <= samplesPerPixel) best = i;
    else break;
  }
  return best;
}

/** Min/max of bins [b0, b1) for one channel (or MONO), normalised to -1..1. */
function aggregate(
  level: PeakLevel,
  channels: number,
  channel: number,
  b0: number,
  b1: number,
  out: { min: number; max: number },
): boolean {
  const lo = Math.max(0, b0);
  const hi = Math.min(level.length, b1);
  if (hi <= lo) return false;
  const d = level.data;
  let mn = 127;
  let mx = -128;
  const c0 = channel === MONO ? 0 : channel;
  const c1 = channel === MONO ? channels : channel + 1;
  for (let b = lo; b < hi; b++) {
    for (let c = c0; c < c1; c++) {
      const i = (b * channels + c) * 2;
      if (d[i] < mn) mn = d[i];
      if (d[i + 1] > mx) mx = d[i + 1];
    }
  }
  // The backend stores round_outward(sample × 128) clipped to int8 (media.compute_peaks).
  out.min = Math.max(-1, Math.min(1, mn / PEAK_SCALE));
  out.max = Math.max(-1, Math.min(1, mx / PEAK_SCALE));
  return true;
}

/** Min and max of one bin, normalised; channel may be MONO. */
function binValue(level: PeakLevel, channels: number, channel: number, b: number, out: { min: number; max: number }) {
  aggregate(level, channels, channel, b, b + 1, out);
}

/**
 * Fill `outMin[i]` / `outMax[i]` (-1..1) for `n` pixel columns starting at song
 * time `t0`, each `dt` seconds wide. Columns without audio get NaN.
 * `channel` is a channel index or MONO.
 */
export function computeColumns(
  pd: PeakData,
  channel: number,
  t0: number,
  dt: number,
  n: number,
  outMin: Float32Array,
  outMax: Float32Array,
): void {
  const channels = pd.channels;
  const ch = channel === MONO || channel < channels ? channel : channels - 1;
  const spp = dt * pd.sampleRate;
  const tmp = { min: 0, max: 0 };
  const tmp2 = { min: 0, max: 0 };
  const base = pd.levels[0];
  if (!base || base.length === 0 || !(dt > 0)) {
    outMin.fill(NaN, 0, n);
    outMax.fill(NaN, 0, n);
    return;
  }

  if (spp >= base.samplesPerBin) {
    const level = pd.levels[chooseLevel(pd, spp)];
    const binsPerSec = pd.sampleRate / level.samplesPerBin;
    for (let i = 0; i < n; i++) {
      const s0 = (t0 + i * dt) * binsPerSec;
      const s1 = (t0 + (i + 1) * dt) * binsPerSec;
      const b0 = Math.floor(s0);
      // Partition bins between columns; every column gets at least one bin, and the
      // last column also takes the partial bin at its right edge (else the end of
      // the song, a partial bin at coarse levels, would never be drawn).
      const b1 = Math.max(b0 + 1, i === n - 1 ? Math.ceil(s1 - 1e-9) : Math.floor(s1));
      if (aggregate(level, channels, ch, b0, b1, tmp)) {
        outMin[i] = tmp.min;
        outMax[i] = tmp.max;
      } else {
        outMin[i] = NaN;
        outMax[i] = NaN;
      }
    }
    return;
  }

  // Zoomed in past the base resolution: interpolate between bin centres.
  const binsPerSec = pd.sampleRate / base.samplesPerBin;
  const last = base.length - 1;
  for (let i = 0; i < n; i++) {
    const pos = (t0 + (i + 0.5) * dt) * binsPerSec - 0.5;
    if (pos < -0.5 || pos > last + 0.5) {
      outMin[i] = NaN;
      outMax[i] = NaN;
      continue;
    }
    const b = Math.min(Math.max(0, Math.floor(pos)), last);
    const b2 = Math.min(b + 1, last);
    const f = Math.min(1, Math.max(0, pos - b));
    binValue(base, channels, ch, b, tmp);
    binValue(base, channels, ch, b2, tmp2);
    const mn = tmp.min + (tmp2.min - tmp.min) * f;
    const mx = tmp.max + (tmp2.max - tmp.max) * f;
    outMin[i] = Math.min(mn, mx);
    outMax[i] = Math.max(mn, mx);
  }
}

/** Approximate memory use of a peak pyramid, in bytes. */
export function peakDataBytes(pd: PeakData): number {
  return pd.levels.reduce((sum, l) => sum + l.data.byteLength, 0);
}
