/**
 * Synthesized sounds: metronome clicks (pre-rendered buffers, played with
 * sample-accurate start times) and the guide-tone voice (sine + triangle with
 * an envelope and a gentle low-pass).
 */
import { FadeParam } from './fade';

export interface ClickBuffers {
  accent: AudioBuffer;
  normal: AudioBuffer;
}

/** A short woodblock-like click: two damped partials plus a 1 ms noise transient. */
function renderClick(ctx: BaseAudioContext, freq: number, peak: number): AudioBuffer {
  const sr = ctx.sampleRate;
  const len = Math.round(sr * 0.06);
  const buf = ctx.createBuffer(1, len, sr);
  const d = buf.getChannelData(0);
  let seed = 12345;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const env = Math.exp(-t / 0.012);
    const body = Math.sin(2 * Math.PI * freq * t) + 0.35 * Math.sin(2 * Math.PI * freq * 2.71 * t) * Math.exp(-t / 0.004);
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const noise = t < 0.001 ? ((seed / 0x7fffffff) * 2 - 1) * (1 - t / 0.001) * 0.4 : 0;
    // 0.5 ms attack ramp avoids a DC step at the start.
    const attack = Math.min(1, t / 0.0005);
    d[i] = peak * attack * (env * body * 0.75 + noise);
  }
  return buf;
}

export function createClickBuffers(ctx: BaseAudioContext): ClickBuffers {
  return { accent: renderClick(ctx, 1760, 0.95), normal: renderClick(ctx, 1175, 0.6) };
}

export function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** Guide-tone envelope (seconds / relative level). */
const ATTACK = 0.015;
const DECAY = 0.12;
const SUSTAIN = 0.7;
const RELEASE = 0.07;

/** One guide note. Created ahead of time; can be cut (faded) if the plan changes. */
export class GuideVoice {
  readonly start: number;
  end: number;
  /** Pitch sounding now (after transposition). */
  midi: number;
  private readonly oscs: OscillatorNode[];
  private readonly env: GainNode;
  private readonly envParam: FadeParam;
  private readonly filter: BiquadFilterNode;
  private stopped = false;

  constructor(
    ctx: AudioContext,
    destination: AudioNode,
    midi: number,
    start: number,
    end: number,
    /** Index of the guide-track note this voice plays (-1 = none). */
    readonly note = -1,
  ) {
    this.start = start;
    this.end = end;
    this.midi = midi;
    const f = midiToHz(midi);
    const sine = ctx.createOscillator();
    sine.type = 'sine';
    sine.frequency.value = f;
    const tri = ctx.createOscillator();
    tri.type = 'triangle';
    tri.frequency.value = f;
    const triGain = ctx.createGain();
    triGain.gain.value = 0.35;
    this.filter = ctx.createBiquadFilter();
    this.filter.type = 'lowpass';
    this.filter.frequency.value = Math.min(6000, f * 6);
    this.filter.Q.value = 0.5;
    this.env = ctx.createGain();
    this.envParam = new FadeParam(this.env.gain, () => ctx.currentTime, 0);
    sine.connect(this.filter);
    tri.connect(triGain).connect(this.filter);
    this.filter.connect(this.env).connect(destination);
    this.oscs = [sine, tri];

    const dur = end - start;
    const attack = Math.min(ATTACK, dur / 3);
    this.envParam.rampTo(start, 1, attack);
    if (dur > attack + 0.02) {
      // Decay towards the sustain level (approximated by a linear ramp, then held).
      this.envParam.rampTo(start + attack, SUSTAIN, Math.min(DECAY, dur - attack - 0.01));
    }
    // Start first: stop() on an oscillator that was never started throws (the stop time would be lost).
    for (const o of this.oscs) o.start(start);
    this.releaseAt(end);
  }

  private releaseAt(t: number): void {
    this.envParam.rampTo(t, 0, RELEASE);
    const stopAt = t + RELEASE + 0.01;
    for (const o of this.oscs) {
      try {
        o.stop(stopAt);
      } catch {
        /* already stopped */
      }
    }
    this.end = t;
  }

  /** True while the note sounds at context time t (started, not yet released). */
  soundingAt(t: number): boolean {
    return !this.stopped && this.start < t && t < this.end;
  }

  /**
   * Keep the note sounding through a re-plan instead of releasing and
   * re-attacking it: from context time t it plays `midi` (a transposition
   * steps the pitch, phase-continuous) and it is released at `end` instead.
   */
  retime(t: number, end: number, midi: number): void {
    if (this.stopped) return;
    const at = Math.max(t, this.start);
    if (midi !== this.midi) {
      const f = midiToHz(midi);
      for (const o of this.oscs) o.frequency.setValueAtTime(f, at);
      this.filter.frequency.setValueAtTime(Math.min(6000, f * 6), at);
      this.midi = midi;
    }
    // Moving the release also drops the rest of the decay: settle on the sustain level.
    const settle = Math.max(0.005, this.start + ATTACK + DECAY - at);
    if (end - at > settle + 0.01) this.envParam.rampTo(at, SUSTAIN, settle);
    this.releaseAt(Math.max(at, end));
  }

  /** Stop the note at context time t (fade out), or drop it if it has not started by then. */
  cut(t: number): void {
    if (this.stopped || t >= this.end) return;
    if (t <= this.start) {
      this.dispose();
      return;
    }
    this.releaseAt(t);
  }

  /** True once the note has finished sounding (safe to forget). */
  finishedBy(t: number): boolean {
    return this.stopped || t > this.end + RELEASE + 0.05;
  }

  dispose(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const o of this.oscs) {
      try {
        o.stop();
      } catch {
        /* never started */
      }
      o.disconnect();
    }
    this.env.disconnect();
    this.filter.disconnect();
  }
}
