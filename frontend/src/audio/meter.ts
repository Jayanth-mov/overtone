/**
 * Cheap stereo peak/RMS metering with two AnalyserNodes (one per channel).
 * Readings are computed on demand from the last `fftSize` samples (≈43 ms at
 * 48 kHz), so a 60 fps reader sees every sample at least once.
 */
import type { MeterReading } from './types';

export const SILENT_METER: MeterReading = Object.freeze({
  peak: Object.freeze([0, 0]) as unknown as [number, number],
  rms: Object.freeze([0, 0]) as unknown as [number, number],
}) as MeterReading;

const WINDOW = 2048;
/** Readings are cached this long so several panels can share one computation per frame. */
const CACHE_MS = 8;

export class StereoMeter {
  readonly input: ChannelSplitterNode;
  private readonly analysers: [AnalyserNode, AnalyserNode];
  private readonly buf: Float32Array<ArrayBuffer>;
  private cache: MeterReading = SILENT_METER;
  private cacheAt = -Infinity;

  constructor(ctx: BaseAudioContext) {
    this.input = ctx.createChannelSplitter(2);
    const make = () => {
      const a = ctx.createAnalyser();
      a.fftSize = WINDOW;
      a.smoothingTimeConstant = 0;
      return a;
    };
    this.analysers = [make(), make()];
    this.input.connect(this.analysers[0], 0);
    this.input.connect(this.analysers[1], 1);
    this.buf = new Float32Array(WINDOW);
  }

  read(): MeterReading {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - this.cacheAt < CACHE_MS) return this.cache;
    const peak: [number, number] = [0, 0];
    const rms: [number, number] = [0, 0];
    for (let c = 0; c < 2; c++) {
      this.analysers[c].getFloatTimeDomainData(this.buf);
      let p = 0;
      let sum = 0;
      const d = this.buf;
      for (let i = 0; i < d.length; i++) {
        const v = d[i];
        const a = v < 0 ? -v : v;
        if (a > p) p = a;
        sum += v * v;
      }
      peak[c] = p;
      rms[c] = Math.sqrt(sum / d.length);
    }
    this.cache = { peak, rms };
    this.cacheAt = now;
    return this.cache;
  }

  disconnect(): void {
    this.input.disconnect();
    for (const a of this.analysers) a.disconnect();
  }
}
