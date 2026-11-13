/**
 * Live pitch tracking with pitchy (McLeod pitch method).
 *
 * Fed with consecutive sample blocks from the capture worklet (each stamped
 * with its first frame index on the AudioContext clock), it analyses a
 * ~43 ms window every ~10 ms and emits one frame per hop, stamped with the
 * context time of the window centre. Runs on the main thread: one MPM call
 * is a pair of 4096-point FFTs, ~0.1 ms.
 */
import { PitchDetector } from 'pitchy';

export interface PitchFrame {
  /** AudioContext time (s) of the analysis window centre. */
  ctx: number;
  /** Fundamental in Hz, 0 when unvoiced or unclear. */
  hz: number;
  /** MPM clarity 0..1. */
  clarity: number;
  /** RMS level of the window, dBFS. */
  levelDb: number;
}

export interface PitchTrackerOptions {
  /** Analysis window in samples (default: ~43 ms rounded to a power of two). */
  windowSize?: number;
  /** Hop in seconds (default 0.01). */
  hopSec?: number;
  minHz?: number;
  maxHz?: number;
  /** Frames below this MPM clarity are unvoiced. */
  minClarity?: number;
  /** Frames quieter than this (dBFS RMS) are unvoiced. */
  minLevelDb?: number;
}

export class PitchTracker {
  readonly windowSize: number;
  readonly hop: number;
  minClarity: number;
  minLevelDb: number;
  private readonly minHz: number;
  private readonly maxHz: number;
  private readonly detector: PitchDetector<Float32Array>;
  private readonly ring: Float32Array;
  private readonly scratch: Float32Array;
  /** Absolute frame index one past the newest sample in the ring. */
  private end = -1;
  /** Samples currently valid in the ring (≤ windowSize). */
  private filled = 0;
  /** Absolute frame index at which the next analysis window ends. */
  private nextEnd = 0;

  constructor(
    readonly sampleRate: number,
    opts: PitchTrackerOptions = {},
  ) {
    this.windowSize = opts.windowSize ?? (sampleRate > 64000 ? 4096 : 2048);
    this.hop = Math.max(32, Math.round(sampleRate * (opts.hopSec ?? 0.01)));
    this.minHz = opts.minHz ?? 60;
    this.maxHz = opts.maxHz ?? 1500;
    this.minClarity = opts.minClarity ?? 0.8;
    this.minLevelDb = opts.minLevelDb ?? -55;
    this.detector = PitchDetector.forFloat32Array(this.windowSize);
    this.detector.minVolumeDecibels = -80;
    this.ring = new Float32Array(this.windowSize);
    this.scratch = new Float32Array(this.windowSize);
  }

  reset(): void {
    this.end = -1;
    this.filled = 0;
    this.nextEnd = 0;
  }

  /**
   * Add a block whose first sample is absolute frame `startFrame`; returns the
   * frames whose windows completed. A gap or overlap in frame numbers restarts
   * the analysis (e.g. after the input was re-attached).
   */
  push(samples: Float32Array, startFrame: number): PitchFrame[] {
    const out: PitchFrame[] = [];
    if (this.end !== startFrame) {
      this.filled = 0;
      this.end = startFrame;
      this.nextEnd = startFrame + this.windowSize;
    }
    const n = this.windowSize;
    for (let i = 0; i < samples.length; i++) {
      this.ring[(this.end + i) % n] = samples[i];
      const absEnd = this.end + i + 1;
      if (this.filled < n) this.filled++;
      if (absEnd === this.nextEnd) {
        if (this.filled >= n) out.push(this.analyse(absEnd));
        this.nextEnd += this.hop;
      }
    }
    this.end += samples.length;
    return out;
  }

  private analyse(absEnd: number): PitchFrame {
    const n = this.windowSize;
    const start = absEnd - n;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const v = this.ring[(start + i) % n];
      this.scratch[i] = v;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / n);
    const levelDb = rms > 0 ? 20 * Math.log10(rms) : -Infinity;
    const ctx = (absEnd - n / 2) / this.sampleRate;
    if (levelDb < this.minLevelDb) return { ctx, hz: 0, clarity: 0, levelDb };
    const [hz, clarity] = this.detector.findPitch(this.scratch, this.sampleRate);
    const voiced = clarity >= this.minClarity && hz >= this.minHz && hz <= this.maxHz;
    return { ctx, hz: voiced ? hz : 0, clarity, levelDb };
  }
}
