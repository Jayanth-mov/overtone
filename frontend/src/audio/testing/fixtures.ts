/**
 * Test fixtures for the audio engine: a synthetic multi-stem song with a known
 * beat grid, melody and sample-exact marker impulses, plus a 16-bit WAV encoder.
 *
 * Pure TypeScript (no DOM / Node APIs): the Playwright specs (Node) write the
 * WAVs to .cache/ and serve them to the browser; unit tests can use it too.
 * Not imported by the app.
 */

export interface SynthSong {
  sampleRate: number;
  /** Seconds. */
  duration: number;
  bpm: number;
  beatsPerBar: number;
  /** Song seconds of every beat and of every downbeat. */
  beats: number[];
  downbeats: number[];
  /** Melody notes (song seconds, MIDI). */
  melody: { start_s: number; end_s: number; midi: number }[];
  /** Times (s, sample-exact) of the marker impulses present in `markerStems` and the mix. */
  markers: number[];
  markerStems: string[];
  /** Stereo PCM per stem: [left, right]. */
  stems: Record<string, [Float32Array, Float32Array]>;
  /** Sum of the stems. */
  mix: [Float32Array, Float32Array];
}

export interface SynthOptions {
  duration?: number;
  sampleRate?: number;
  bpm?: number;
  stems?: string[];
  /** Marker impulse times (s). Default: every 5 s from 2.5 s. */
  markers?: number[];
  /** Stems that carry the marker impulses (default vocals + bass). */
  markerStems?: string[];
  /** Linear amplitude of each marker impulse. */
  markerAmp?: number;
}

const DEFAULT_STEMS = ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other'];

/** Deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const hz = (midi: number) => 440 * Math.pow(2, (midi - 69) / 12);

/** C – G – Am – F, one chord per bar (MIDI triads around middle C). */
const CHORDS = [
  [60, 64, 67],
  [55, 59, 62],
  [57, 60, 64],
  [53, 57, 60],
];
/** A simple tune: one note per beat over four bars (0 = rest). */
const TUNE = [72, 74, 76, 0, 74, 71, 67, 0, 69, 72, 76, 74, 72, 69, 65, 0];

export function synthSong(opts: SynthOptions = {}): SynthSong {
  const sr = opts.sampleRate ?? 44100;
  const duration = opts.duration ?? 30;
  const bpm = opts.bpm ?? 100;
  const beatsPerBar = 4;
  const n = Math.round(duration * sr);
  const beat = 60 / bpm;
  const names = opts.stems ?? DEFAULT_STEMS;
  const markerStems = (opts.markerStems ?? ['vocals', 'bass']).filter((s) => names.includes(s));
  const markers = (opts.markers ?? Array.from({ length: Math.floor((duration - 2.5) / 5) + 1 }, (_, i) => 2.5 + 5 * i)).filter(
    (t) => t > 0 && t < duration - 0.1,
  );
  const markerAmp = opts.markerAmp ?? 0.45;

  const beats: number[] = [];
  const downbeats: number[] = [];
  for (let i = 0, t = 0; t < duration - 1e-9; i++, t = i * beat) {
    beats.push(+t.toFixed(9));
    if (i % beatsPerBar === 0) downbeats.push(+t.toFixed(9));
  }

  const stems: Record<string, [Float32Array, Float32Array]> = {};
  const melody: SynthSong['melody'] = [];
  const pan = (l: Float32Array, r: Float32Array, i: number, v: number, p: number) => {
    // p in [-1, 1]; constant-power pan.
    const a = ((p + 1) * Math.PI) / 4;
    l[i] += v * Math.cos(a);
    r[i] += v * Math.sin(a);
  };

  for (const name of names) {
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    const rand = rng(name.length * 7919 + name.charCodeAt(0));
    for (let b = 0; b < beats.length; b++) {
      const t0 = beats[b];
      const i0 = Math.round(t0 * sr);
      const bar = Math.floor(b / beatsPerBar);
      const posInBar = b % beatsPerBar;
      const chord = CHORDS[bar % CHORDS.length];
      if (name === 'drums') {
        // Kick on 1 and 3, snare on 2 and 4, hi-hat on eighths.
        if (posInBar % 2 === 0) {
          for (let k = 0; k < 0.25 * sr && i0 + k < n; k++) {
            const t = k / sr;
            const f = 50 + 70 * Math.exp(-t / 0.03);
            const v = 0.5 * Math.sin(2 * Math.PI * f * t) * Math.exp(-t / 0.12);
            pan(L, R, i0 + k, v * 0.35, 0);
          }
        } else {
          for (let k = 0; k < 0.2 * sr && i0 + k < n; k++) {
            const t = k / sr;
            const v = ((rand() * 2 - 1) * 0.7 + 0.3 * Math.sin(2 * Math.PI * 185 * t)) * Math.exp(-t / 0.07);
            pan(L, R, i0 + k, v * 0.16, 0.1);
          }
        }
        for (const off of [0, beat / 2]) {
          const ih = i0 + Math.round(off * sr);
          let prev = 0;
          for (let k = 0; k < 0.05 * sr && ih + k < n; k++) {
            const w = rand() * 2 - 1;
            const hp = w - prev; // crude high-pass
            prev = w;
            pan(L, R, ih + k, hp * 0.05 * Math.exp(-(k / sr) / 0.012), 0.4);
          }
        }
      } else if (name === 'bass') {
        const f = hz(chord[0] - 24);
        for (let k = 0; k < beat * sr * 0.95 && i0 + k < n; k++) {
          const t = k / sr;
          const env = Math.min(1, t / 0.005) * Math.exp(-t / 0.5);
          const v = (Math.sin(2 * Math.PI * f * t) + 0.3 * Math.sin(4 * Math.PI * f * t)) * env;
          pan(L, R, i0 + k, v * 0.09, 0);
        }
      } else if (name === 'piano') {
        if (posInBar === 0 || posInBar === 2) {
          for (const m of chord) {
            const f = hz(m);
            for (let k = 0; k < 2 * beat * sr && i0 + k < n; k++) {
              const t = k / sr;
              const env = Math.min(1, t / 0.003) * Math.exp(-t / 0.6);
              const v = (Math.sin(2 * Math.PI * f * t) + 0.4 * Math.sin(4 * Math.PI * f * t) * Math.exp(-t / 0.2)) * env;
              pan(L, R, i0 + k, v * 0.03, -0.3);
            }
          }
        }
      } else if (name === 'guitar') {
        // Karplus-Strong plucks arpeggiating the chord on eighths.
        for (let e = 0; e < 2; e++) {
          const m = chord[(posInBar * 2 + e) % 3] + 12;
          const period = Math.max(2, Math.round(sr / hz(m)));
          const ring = new Float32Array(period);
          for (let k = 0; k < period; k++) ring[k] = rand() * 2 - 1;
          const ib = i0 + Math.round((e * beat * sr) / 2);
          let idx = 0;
          for (let k = 0; k < beat * sr && ib + k < n; k++) {
            const next = (idx + 1) % period;
            const v = ring[idx];
            ring[idx] = 0.497 * (ring[idx] + ring[next]);
            idx = next;
            pan(L, R, ib + k, v * 0.05, 0.5);
          }
        }
      } else if (name === 'other') {
        if (posInBar === 0) {
          for (const m of chord) {
            const f = hz(m - 12);
            for (let k = 0; k < beatsPerBar * beat * sr && i0 + k < n; k++) {
              const t = k / sr;
              const env = Math.min(1, t / 0.2) * Math.min(1, (beatsPerBar * beat - t) / 0.2);
              const v = (Math.sin(2 * Math.PI * f * t) + 0.5 * Math.sin(2 * Math.PI * f * 1.003 * t)) * env;
              pan(L, R, i0 + k, v * 0.015, -0.6);
            }
          }
        }
      } else if (name === 'vocals') {
        const m = TUNE[b % TUNE.length];
        if (m > 0) {
          const f0 = hz(m);
          const len = beat * 0.9;
          melody.push({ start_s: t0, end_s: +(t0 + len).toFixed(9), midi: m });
          let phase = 0;
          for (let k = 0; k < len * sr && i0 + k < n; k++) {
            const t = k / sr;
            const f = f0 * (1 + 0.006 * Math.sin(2 * Math.PI * 5.5 * t) * Math.min(1, t / 0.2));
            phase += (2 * Math.PI * f) / sr;
            const env = Math.min(1, t / 0.03) * Math.min(1, (len - t) / 0.05);
            const v = (Math.sin(phase) + 0.3 * Math.sin(2 * phase) + 0.12 * Math.sin(3 * phase)) * env;
            pan(L, R, i0 + k, v * 0.07, 0);
          }
        }
      } else {
        // Unknown stem name: a quiet tone so it is audible and distinct.
        const f = hz(chord[1]);
        for (let k = 0; k < beat * sr * 0.5 && i0 + k < n; k++) {
          const t = k / sr;
          pan(L, R, i0 + k, 0.04 * Math.sin(2 * Math.PI * f * t) * Math.exp(-t / 0.2), 0);
        }
      }
    }
    if (markerStems.includes(name)) {
      for (const t of markers) {
        const i = Math.round(t * sr);
        L[i] += markerAmp;
        R[i] += markerAmp;
      }
    }
    stems[name] = [L, R];
  }

  const mixL = new Float32Array(n);
  const mixR = new Float32Array(n);
  for (const name of names) {
    const [l, r] = stems[name];
    for (let i = 0; i < n; i++) {
      mixL[i] += l[i];
      mixR[i] += r[i];
    }
  }
  return { sampleRate: sr, duration: n / sr, bpm, beatsPerBar, beats, downbeats, melody, markers, markerStems, stems, mix: [mixL, mixR] };
}

/** Encode PCM channels as a 16-bit little-endian WAV file. */
export function encodeWav(channels: Float32Array[], sampleRate: number): Uint8Array {
  const nch = channels.length;
  const frames = channels[0]?.length ?? 0;
  const dataBytes = frames * nch * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, nch, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * nch * 2, true);
  v.setUint16(32, nch * 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, dataBytes, true);
  let o = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < nch; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      v.setInt16(o, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
      o += 2;
    }
  }
  return new Uint8Array(buf);
}

/**
 * Source of an AudioWorklet processor ("ot-recorder") that records channel 0
 * of each input from a given context frame, for alignment checks in tests.
 * Message {cmd:'arm', from: frame, frames} starts a recording; when complete
 * it posts {startFrame, data: Float32Array[]} (one array per input).
 */
export const RECORDER_WORKLET_SOURCE = `
class OtRecorder extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.inputsN = options.numberOfInputs;
    this.job = null;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.cmd === 'arm') this.job = { from: m.from, frames: m.frames, data: Array.from({ length: this.inputsN }, () => new Float32Array(m.frames)) };
    };
  }
  process(inputs) {
    const job = this.job;
    if (!job) return true;
    const blockStart = currentFrame;
    const len = 128;
    for (let k = 0; k < this.inputsN; k++) {
      const ch = inputs[k] && inputs[k][0];
      if (!ch) continue;
      for (let i = 0; i < ch.length; i++) {
        const f = blockStart + i - job.from;
        if (f >= 0 && f < job.frames) job.data[k][f] = ch[i];
      }
    }
    if (blockStart + len - job.from >= job.frames) {
      this.port.postMessage({ startFrame: job.from, data: job.data }, job.data.map((d) => d.buffer));
      this.job = null;
    }
    return true;
  }
}
registerProcessor('ot-recorder', OtRecorder);
`;
