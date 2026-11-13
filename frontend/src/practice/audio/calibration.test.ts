import { describe, expect, it, vi } from 'vitest';
import { detectClicks, makeChirp, summarizeLags } from './calibration';

const SR = 48000;

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * What the microphone records when chirps are played at `clickFrames`: each
 * arrives `delay` seconds later through a small speaker (band-limited, quieter),
 * followed by a weaker room reflection, over a noise floor. Clicks listed in
 * `drop` never arrive (masked by a cough, say).
 */
function recording(opts: {
  clickFrames: number[];
  recStart: number;
  seconds: number;
  delay: number;
  gain?: number;
  noise?: number;
  drop?: number[];
  jitter?: number;
  seed?: number;
}): Float32Array {
  const r = rng(opts.seed ?? 3);
  const rec = new Float32Array(Math.round(opts.seconds * SR));
  const chirp = makeChirp(SR);
  opts.clickFrames.forEach((cf, k) => {
    if (opts.drop?.includes(k)) return;
    const extra = opts.jitter ? (r() - 0.5) * 2 * opts.jitter : 0;
    const at = cf - opts.recStart + Math.round((opts.delay + extra) * SR);
    const echo = at + Math.round(0.011 * SR);
    for (let i = 0; i < chirp.length; i++) {
      if (at + i < rec.length) rec[at + i] += (opts.gain ?? 0.2) * chirp[i];
      if (echo + i < rec.length) rec[echo + i] += 0.35 * (opts.gain ?? 0.2) * chirp[i];
    }
  });
  // Crude speaker/mic colouring: one-pole low-pass.
  let y = 0;
  for (let i = 0; i < rec.length; i++) {
    y += 0.6 * (rec[i] - y);
    rec[i] = y + (opts.noise ?? 0.002) * (r() * 2 - 1);
  }
  return rec;
}

const RECSTART = 1_200_000; // the context clock had been running for 25 s
const CLICKS = Array.from({ length: 8 }, (_, k) => RECSTART + Math.round((0.35 + k * 0.6) * SR));

describe('latency calibration', () => {
  it('finds the round trip of every click to the sample', () => {
    const rec = recording({ clickFrames: CLICKS, recStart: RECSTART, seconds: 5.6, delay: 0.0873 });
    const det = detectClicks(rec, RECSTART, SR, makeChirp(SR), CLICKS);
    for (const d of det) {
      expect(d.lag).toBeGreaterThan(0.0873 - 2 / SR);
      expect(d.lag).toBeLessThan(0.0873 + 3 / SR);
      expect(d.snr).toBeGreaterThan(6);
    }
    const sum = summarizeLags(det.map((d) => d.lag));
    expect(sum.ok).toBe(true);
    expect(sum.roundTripMs).toBeCloseTo(87.3, 0);
    expect(sum.used).toBe(8);
  });

  it('works with a faint signal in noise and a few lost clicks', () => {
    const rec = recording({
      clickFrames: CLICKS,
      recStart: RECSTART,
      seconds: 5.6,
      delay: 0.142,
      gain: 0.02,
      noise: 0.006,
      drop: [2, 5],
    });
    const det = detectClicks(rec, RECSTART, SR, makeChirp(SR), CLICKS);
    expect(Number.isNaN(det[2].lag)).toBe(true);
    expect(Number.isNaN(det[5].lag)).toBe(true);
    const sum = summarizeLags(det.map((d) => d.lag));
    expect(sum.ok).toBe(true);
    expect(sum.used).toBe(6);
    expect(Math.abs(sum.roundTripMs - 142)).toBeLessThan(0.2);
  });

  it('fails clearly when nothing was heard', () => {
    const rec = recording({ clickFrames: CLICKS, recStart: RECSTART, seconds: 5.6, delay: 0.08, drop: [0, 1, 2, 3, 4, 5, 6, 7] });
    const det = detectClicks(rec, RECSTART, SR, makeChirp(SR), CLICKS);
    const sum = summarizeLags(det.map((d) => d.lag));
    expect(sum.ok).toBe(false);
    expect(sum.reason).toMatch(/did not pick up|clicks were heard/);
  });

  it('rejects measurements that disagree', () => {
    const sum = summarizeLags([0.08, 0.13, 0.05, 0.2, 0.11, 0.09, 0.16, 0.07]);
    expect(sum.ok).toBe(false);
    expect(sum.reason).toMatch(/disagreed/);
  });

  it('ignores one outlier among consistent lags', () => {
    const sum = summarizeLags([0.081, 0.0812, 0.0809, 0.25, 0.0811, 0.081, 0.0808, 0.0811]);
    expect(sum.ok).toBe(true);
    expect(sum.used).toBe(7);
    expect(sum.roundTripMs).toBeCloseTo(81.0, 0);
  });

  it('makes a windowed chirp that starts and ends silent', () => {
    const c = makeChirp(SR);
    expect(c.length).toBe(Math.round(0.012 * SR));
    expect(Math.abs(c[0])).toBeLessThan(1e-6);
    expect(Math.abs(c[c.length - 1])).toBeLessThan(1e-3);
    expect(Math.max(...Array.from(c, Math.abs))).toBeGreaterThan(0.9);
  });
});

describe('runCalibration', () => {
  it('schedules clicks on the context and measures them from the capture stream', async () => {
    const { runCalibration } = await import('./calibration');
    vi.useFakeTimers();
    try {
      const sr = 48000;
      const delay = 0.0634; // the simulated round trip
      let ctxTime = 12.5; // the context has been running a while
      const scheduled: number[] = [];
      let chirp: Float32Array | null = null;
      const ctx = {
        sampleRate: sr,
        state: 'running',
        get currentTime() {
          return ctxTime;
        },
        destination: {},
        resume: async () => undefined,
        createBuffer: (_ch: number, len: number) => {
          const data = new Float32Array(len);
          return { copyToChannel: (src: Float32Array) => data.set(src), data };
        },
        createGain: () => ({ gain: { value: 1 }, connect: () => undefined, disconnect: () => undefined }),
        createBufferSource: () => {
          const node = {
            buffer: null as null | { data: Float32Array },
            connect: () => undefined,
            start: (at: number) => {
              scheduled.push(at);
              chirp = node.buffer?.data ?? null;
            },
          };
          return node;
        },
      };
      // The "microphone": 1024-frame blocks stamped with context frames; each
      // scheduled chirp arrives `delay` later at a third of its level, in noise.
      const listeners = new Set<(s: Float32Array, f: number) => void>();
      let frame = Math.round(ctxTime * sr);
      let seed = 1;
      const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.004;
      const pump = setInterval(() => {
        ctxTime += 1024 / sr;
        const block = new Float32Array(1024);
        for (let i = 0; i < 1024; i++) {
          const t = (frame + i) / sr;
          let v = noise();
          for (const at of scheduled) {
            const k = Math.round((t - at - delay) * sr);
            if (chirp && k >= 0 && k < chirp.length) v += 0.33 * chirp[k];
          }
          block[i] = v;
        }
        for (const l of listeners) l(block, frame);
        frame += 1024;
      }, (1024 / sr) * 1000);
      const capture = {
        onBlock(cb: (s: Float32Array, f: number) => void) {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
      };
      const progress: number[] = [];
      const done = runCalibration(ctx as unknown as AudioContext, capture, { onProgress: (p) => progress.push(p) });
      await vi.advanceTimersByTimeAsync(7000);
      const run = await done;
      clearInterval(pump);
      expect(scheduled).toHaveLength(8);
      expect(run.summary.ok).toBe(true);
      expect(run.summary.used).toBe(8);
      expect(Math.abs(run.summary.roundTripMs - delay * 1000)).toBeLessThan(0.1);
      expect(progress[progress.length - 1]).toBe(1);
      expect(listeners.size).toBe(0); // unsubscribed afterwards
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('detectClicks correlation', () => {
  /** The textbook direct correlation the FFT version must reproduce (|Σ rec·template| per lag). */
  function directPeak(rec: Float32Array, recStart: number, template: Float32Array, clickFrame: number, maxLag: number): number {
    let best = -1;
    let bestVal = 0;
    for (let lag = 0; lag <= maxLag; lag++) {
      const s = clickFrame - recStart + lag;
      if (s < 0 || s + template.length > rec.length) continue;
      let acc = 0;
      for (let i = 0; i < template.length; i++) acc += rec[s + i] * template[i];
      if (Math.abs(acc) > bestVal) {
        bestVal = Math.abs(acc);
        best = lag;
      }
    }
    return best;
  }

  it('finds the same correlation peaks as the direct sum, including clicks near the recording edges', () => {
    const template = makeChirp(SR);
    // A recording that starts late and ends early: the first and last searches run off its edges.
    const recStart = CLICKS[0] + Math.round(0.03 * SR);
    const rec = recording({ clickFrames: CLICKS, recStart, seconds: 4.55, delay: 0.0571, noise: 0.01, seed: 11 });
    const maxLag = Math.round(0.5 * SR);
    const found = detectClicks(rec, recStart, SR, template, CLICKS, { maxLagSec: 0.5, minSnr: 0 });
    CLICKS.forEach((cf, k) => {
      const ref = directPeak(rec, recStart, template, cf, maxLag);
      const lag = found[k].lag;
      if (ref < 0) expect(Number.isNaN(lag), `click ${k}`).toBe(true);
      // The detector may prefer an earlier direct-sound peak over a stronger echo; the
      // correlation itself must agree: the strongest lag is the same or the echo of it.
      else expect([ref, ref - Math.round(0.011 * SR)].some((l) => Math.abs(lag * SR - l) <= 1), `click ${k}`).toBe(true);
    });
  });
});
