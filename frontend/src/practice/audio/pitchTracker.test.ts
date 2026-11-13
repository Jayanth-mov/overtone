import { describe, expect, it } from 'vitest';
import { hzToMidi, midiToHz } from '../music';
import { SingScorer, type SingTarget } from '../scoring/sing';
import { PitchTracker, type PitchFrame } from './pitchTracker';

const SR = 48000;

/** A sung-vowel-like tone: harmonic series with formant-ish weights, optional vibrato. */
function voice(
  pitchAt: (t: number) => number | null,
  seconds: number,
  opts: { vibratoCents?: number; vibratoHz?: number; level?: number; noise?: number } = {},
): Float32Array {
  const n = Math.round(seconds * SR);
  const out = new Float32Array(n);
  const harmonics = [1, 0.7, 0.45, 0.5, 0.25, 0.18, 0.1, 0.08];
  let phase = 0;
  let seed = 12345;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const m = pitchAt(t);
    let v = 0;
    if (m !== null) {
      const vib = ((opts.vibratoCents ?? 0) / 100) * Math.sin(2 * Math.PI * (opts.vibratoHz ?? 5.5) * t);
      const f = midiToHz(m + vib);
      phase += (2 * Math.PI * f) / SR;
      for (let h = 0; h < harmonics.length; h++) v += harmonics[h] * Math.sin((h + 1) * phase);
      v *= (opts.level ?? 0.25) / 2.5;
    }
    out[i] = v + (opts.noise ?? 0) * (rand() * 2 - 1);
  }
  return out;
}

/** Feed a signal in uneven blocks, like the capture worklet would. */
function track(signal: Float32Array, startFrame = 480000): PitchFrame[] {
  const tr = new PitchTracker(SR);
  const out: PitchFrame[] = [];
  const sizes = [1024, 128, 2048, 777, 1024];
  let pos = 0;
  let k = 0;
  while (pos < signal.length) {
    const len = Math.min(sizes[k++ % sizes.length], signal.length - pos);
    out.push(...tr.push(signal.subarray(pos, pos + len), startFrame + pos));
    pos += len;
  }
  return out;
}

describe('PitchTracker', () => {
  it('tracks a steady tone to within a few cents, one frame per 10 ms', () => {
    const frames = track(voice(() => 57, 1)); // A3, 220 Hz
    expect(frames.length).toBeGreaterThan(90);
    const voiced = frames.filter((f) => f.hz > 0);
    expect(voiced.length / frames.length).toBeGreaterThan(0.95);
    for (const f of voiced) expect(Math.abs(hzToMidi(f.hz) - 57) * 100).toBeLessThan(5);
    // Frame stamps: context time of each window centre, 10 ms apart.
    for (let i = 1; i < frames.length; i++) expect(frames[i].ctx - frames[i - 1].ctx).toBeCloseTo(0.01, 6);
    expect(frames[0].ctx).toBeCloseTo((480000 + 2048 - 1024) / SR, 6);
  });

  it('covers the vocal range from a low bass to a high soprano', () => {
    for (const m of [40, 48, 60, 72, 84]) {
      const voiced = track(voice(() => m, 0.5)).filter((f) => f.hz > 0);
      expect(voiced.length, `midi ${m}`).toBeGreaterThan(30);
      const errs = voiced.map((f) => Math.abs(hzToMidi(f.hz) - m) * 100).sort((a, b) => a - b);
      expect(errs[errs.length >> 1], `midi ${m}`).toBeLessThan(10);
    }
  });

  it('follows vibrato', () => {
    const sig = voice(() => 64, 1.5, { vibratoCents: 60, vibratoHz: 5.5 });
    const frames = track(sig, 0).filter((f) => f.hz > 0);
    const devs = frames.map((f) => (hzToMidi(f.hz) - 64) * 100);
    // The trace swings close to ±60 cents and stays centred.
    expect(Math.max(...devs)).toBeGreaterThan(40);
    expect(Math.min(...devs)).toBeLessThan(-40);
    expect(Math.abs(devs.reduce((a, b) => a + b, 0) / devs.length)).toBeLessThan(8);
  });

  it('reports silence and quiet noise as unvoiced', () => {
    expect(track(new Float32Array(SR)).every((f) => f.hz === 0)).toBe(true);
    const noise = voice(() => null, 1, { noise: 0.0005 });
    expect(track(noise).every((f) => f.hz === 0)).toBe(true);
  });

  it('restarts cleanly after a gap in the frame numbers', () => {
    const tr = new PitchTracker(SR);
    const sig = voice(() => 60, 0.2);
    const a = tr.push(sig, 0);
    const b = tr.push(sig, 1_000_000); // input re-attached elsewhere on the clock
    expect(a.length).toBeGreaterThan(10);
    expect(b.length).toBe(a.length);
    expect(b[0].ctx).toBeCloseTo((1_000_000 + 1024) / SR, 6);
  });
});

describe('microphone audio → pitch tracker → singing scorer', () => {
  const melody: SingTarget[] = [
    { start: 0.3, end: 1.0, midi: 57, lyric: 'Hel-', scored: true },
    { start: 1.0, end: 1.6, midi: 60, lyric: 'lo', scored: true },
    { start: 1.8, end: 2.6, midi: 64, lyric: 'world', scored: true },
  ];
  const sing = (pitchAt: (t: number) => number | null, opts = {}) => {
    const sig = voice(pitchAt, 2.9, opts);
    const scorer = new SingScorer(melody, { toleranceCents: 50 });
    // Song time = audio time here (no latency, speed 1).
    for (const f of track(sig, 0)) scorer.push({ t: f.ctx, song: f.ctx, hz: f.hz, speed: 1, playing: true });
    scorer.flush();
    scorer.finalizeUntil(2.9);
    return scorer.notes.map((n) => n.status);
  };
  const target = (t: number) => melody.find((m) => t >= m.start && t < m.end)?.midi ?? null;

  it('hits a melody sung with vibrato and a late, scooped start', () => {
    const scooped = (t: number) => {
      const m = melody.find((n) => t >= n.start + 0.06 && t < n.end);
      if (!m) return null;
      const into = t - m.start - 0.06;
      return m.midi - (into < 0.08 ? (0.08 - into) * 10 : 0); // starts ~80 cents flat, slides up
    };
    expect(sing(scooped, { vibratoCents: 45 })).toEqual(['hit', 'hit', 'hit']);
  });

  it('hits a melody sung an octave lower', () => {
    expect(sing((t) => (target(t) === null ? null : (target(t) as number) - 12))).toEqual(['hit', 'hit', 'hit']);
  });

  it('misses a melody sung a whole tone off', () => {
    expect(sing((t) => (target(t) === null ? null : (target(t) as number) + 2))).toEqual(['miss', 'miss', 'miss']);
  });
});
