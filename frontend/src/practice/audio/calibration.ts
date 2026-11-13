/**
 * Round-trip latency calibration.
 *
 * We play a train of short chirps through the engine's AudioContext at known
 * context times, record the microphone through the capture worklet (whose
 * blocks carry context frame numbers), and find each chirp in the recording by
 * cross-correlation. The lag between scheduled and recorded time is the round
 * trip: output latency + acoustic path + input latency.
 *
 * Chirps (a 1.2→4.8 kHz sweep) give a sharp correlation peak that survives
 * room noise and small speakers; several of them let us reject outliers and
 * report how consistent the measurement was.
 */
import { fft } from './fft';

export interface ChirpOptions {
  f0?: number;
  f1?: number;
  durationSec?: number;
}

/** Hann-windowed linear chirp. */
export function makeChirp(sampleRate: number, opts: ChirpOptions = {}): Float32Array {
  const f0 = opts.f0 ?? 1200;
  const f1 = opts.f1 ?? 4800;
  const dur = opts.durationSec ?? 0.012;
  const n = Math.max(16, Math.round(sampleRate * dur));
  const out = new Float32Array(n);
  const k = (f1 - f0) / dur;
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    out[i] = w * Math.sin(2 * Math.PI * (f0 * t + 0.5 * k * t * t));
  }
  return out;
}

export interface ClickDetection {
  /** Lag in seconds, NaN when the click was not found. */
  lag: number;
  /** Correlation peak relative to the typical correlation level around it. */
  snr: number;
}

export interface DetectOptions {
  minLagSec?: number;
  /** Must stay below the spacing between clicks, or the next click can be found instead. */
  maxLagSec?: number;
  /**
   * Minimum peak-to-median ratio of |correlation| to accept a detection. Pure
   * noise reaches ~6 over a 0.5 s window; a click heard at all is far above 12.
   */
  minSnr?: number;
}

/**
 * Find each scheduled click in a recording.
 * @param recording mono samples; recording[0] is at context frame `recStartFrame`
 * @param clickFrames context frame at which each click started playing
 */
export function detectClicks(
  recording: Float32Array,
  recStartFrame: number,
  sampleRate: number,
  template: Float32Array,
  clickFrames: number[],
  opts: DetectOptions = {},
): ClickDetection[] {
  const minLag = Math.round((opts.minLagSec ?? 0) * sampleRate);
  const maxLag = Math.round((opts.maxLagSec ?? 0.5) * sampleRate);
  const minSnr = opts.minSnr ?? 12;
  const m = template.length;
  const lags = maxLag - minLag + 1;
  const corr = new Float64Array(lags);
  // Cross-correlation by FFT (the direct sum is 8 × 24k lags × 576 taps ≈ 0.4 s of
  // main-thread time at 48 kHz). Zero-padded to cover every lag without wrap-around.
  let n = 1;
  while (n < lags + m - 1) n <<= 1;
  const tRe = new Float64Array(n);
  const tIm = new Float64Array(n);
  tRe.set(template);
  fft(tRe, tIm);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  return clickFrames.map((clickFrame) => {
    const base = clickFrame - recStartFrame;
    // Segment covering every window [base + lag, base + lag + m) of the search.
    re.fill(0);
    im.fill(0);
    const from = base + minLag;
    for (let j = 0; j < lags + m - 1; j++) {
      const k = from + j;
      if (k >= 0 && k < recording.length) re[j] = recording[k];
    }
    fft(re, im);
    // Multiply by the conjugate template spectrum, then inverse FFT (conjugate trick).
    for (let k = 0; k < n; k++) {
      const a = re[k];
      const b = im[k];
      re[k] = a * tRe[k] + b * tIm[k];
      im[k] = -(b * tRe[k] - a * tIm[k]);
    }
    fft(re, im);
    let best = -1;
    let bestVal = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      const s = base + lag;
      // A window that runs off the recording is not a measurement.
      const v = s >= 0 && s + m <= recording.length ? Math.abs(re[lag - minLag] / n) : 0;
      corr[lag - minLag] = v;
      if (v > bestVal) {
        bestVal = v;
        best = lag;
      }
    }
    if (best < 0 || bestVal <= 0) return { lag: Number.NaN, snr: 0 };
    const sorted = Array.from(corr).sort((a, b) => a - b);
    const typical = sorted[sorted.length >> 1] || 1e-12;
    const snr = bestVal / typical;
    if (snr < minSnr) return { lag: Number.NaN, snr };
    // Prefer the direct sound: the earliest peak of at least half the maximum
    // (a room reflection can occasionally be the strongest arrival).
    let first = best;
    for (let lag = minLag; lag < best; lag++) {
      if (corr[lag - minLag] >= 0.5 * bestVal) {
        first = lag;
        const end = Math.min(best, lag + Math.round(0.002 * sampleRate));
        for (let k = lag; k <= end; k++) if (corr[k - minLag] > corr[first - minLag]) first = k;
        break;
      }
    }
    return { lag: first / sampleRate, snr };
  });
}

export interface LagSummary {
  ok: boolean;
  /** Round trip in ms (mean of the inliers). */
  roundTripMs: number;
  /** Max deviation of the inliers from the median (ms). */
  spreadMs: number;
  used: number;
  total: number;
  reason: string | null;
}

/** Combine per-click lags: median, reject outliers, require agreement. */
export function summarizeLags(lags: number[], opts: { minValid?: number; maxSpreadMs?: number } = {}): LagSummary {
  const total = lags.length;
  const valid = lags.filter((l) => Number.isFinite(l)).map((l) => l * 1000);
  const minValid = opts.minValid ?? Math.max(3, Math.ceil(total / 2));
  const maxSpread = opts.maxSpreadMs ?? 4;
  if (valid.length < minValid) {
    return {
      ok: false,
      roundTripMs: Number.NaN,
      spreadMs: Number.NaN,
      used: valid.length,
      total,
      reason:
        valid.length === 0
          ? 'The microphone did not pick up the test clicks. Turn the volume up, or hold your headphones next to the microphone.'
          : `Only ${valid.length} of ${total} clicks were heard clearly. Turn the volume up and keep the room quiet.`,
    };
  }
  const sorted = [...valid].sort((a, b) => a - b);
  const med = sorted[sorted.length >> 1];
  const inliers = valid.filter((v) => Math.abs(v - med) <= maxSpread);
  if (inliers.length < minValid) {
    return {
      ok: false,
      roundTripMs: med,
      spreadMs: Math.max(...valid.map((v) => Math.abs(v - med))),
      used: inliers.length,
      total,
      reason: 'The measurements disagreed (echo or noise). Try again in a quieter spot, closer to the speaker.',
    };
  }
  const mean = inliers.reduce((a, b) => a + b, 0) / inliers.length;
  const spread = Math.max(...inliers.map((v) => Math.abs(v - med)));
  return { ok: true, roundTripMs: mean, spreadMs: spread, used: inliers.length, total, reason: null };
}

// --------------------------------------------------------------------------- //
// Running a calibration on a live context
// --------------------------------------------------------------------------- //

export interface CaptureSource {
  /** Subscribe to raw capture blocks; returns an unsubscribe function. */
  onBlock(cb: (samples: Float32Array, startFrame: number) => void): () => void;
}

export interface CalibrationRun {
  summary: LagSummary;
  detections: ClickDetection[];
  /** Peak level of the recording (dBFS), for diagnostics. */
  peakDb: number;
  sampleRate: number;
}

export interface RunOptions {
  clicks?: number;
  intervalSec?: number;
  gain?: number;
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
}

export async function runCalibration(ctx: AudioContext, capture: CaptureSource, opts: RunOptions = {}): Promise<CalibrationRun> {
  const clicks = opts.clicks ?? 8;
  const interval = opts.intervalSec ?? 0.6;
  const sr = ctx.sampleRate;
  if (ctx.state !== 'running') await ctx.resume();

  const template = makeChirp(sr);
  const buffer = ctx.createBuffer(1, template.length, sr);
  buffer.copyToChannel(new Float32Array(template), 0);
  const out = ctx.createGain();
  out.gain.value = opts.gain ?? 0.7;
  out.connect(ctx.destination);

  const blocks: { frame: number; samples: Float32Array }[] = [];
  const off = capture.onBlock((samples, frame) => blocks.push({ frame, samples: new Float32Array(samples) }));

  const t0 = ctx.currentTime + 0.35;
  const clickFrames: number[] = [];
  for (let i = 0; i < clicks; i++) {
    const at = t0 + i * interval;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(out);
    src.start(at);
    clickFrames.push(Math.round(at * sr));
  }
  const endAt = t0 + (clicks - 1) * interval + 0.8;

  try {
    await new Promise<void>((resolve, reject) => {
      const tick = () => {
        if (opts.signal?.aborted) {
          reject(new DOMException('Calibration cancelled', 'AbortError'));
          return;
        }
        const now = ctx.currentTime;
        opts.onProgress?.(Math.min(1, Math.max(0, (now - (t0 - 0.35)) / (endAt - (t0 - 0.35)))));
        if (now >= endAt) resolve();
        else setTimeout(tick, 50);
      };
      tick();
    });
  } finally {
    off();
    out.disconnect();
  }

  if (blocks.length === 0) {
    return {
      summary: {
        ok: false,
        roundTripMs: Number.NaN,
        spreadMs: Number.NaN,
        used: 0,
        total: clicks,
        reason: 'No audio arrived from the microphone.',
      },
      detections: [],
      peakDb: -Infinity,
      sampleRate: sr,
    };
  }
  // Stitch blocks into one contiguous recording (zero-fill any gaps).
  const first = blocks[0].frame;
  const lastBlock = blocks[blocks.length - 1];
  const total = lastBlock.frame + lastBlock.samples.length - first;
  const rec = new Float32Array(total);
  let peak = 0;
  for (const b of blocks) {
    rec.set(b.samples, b.frame - first);
    for (let i = 0; i < b.samples.length; i++) peak = Math.max(peak, Math.abs(b.samples[i]));
  }
  const detections = detectClicks(rec, first, sr, template, clickFrames, {
    minLagSec: 0,
    maxLagSec: Math.min(0.5, interval - 0.05),
  });
  return {
    summary: summarizeLags(detections.map((d) => d.lag)),
    detections,
    peakDb: peak > 0 ? 20 * Math.log10(peak) : -Infinity,
    sampleRate: sr,
  };
}
