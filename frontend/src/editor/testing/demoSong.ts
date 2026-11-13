/**
 * A synthetic but realistic song for tests and visual checks of the Editor:
 * about three minutes of drums, bass, guitar, piano, vocals and a pad with
 * verse/chorus dynamics, plus everything the backend would serve for it: the
 * song record, the score, peaks (spec §5 format), spectrogram tiles (a real STFT
 * of the mix, magma-coloured, encoded as PNG) and WAV audio.
 *
 * Pure TypeScript with no Node or browser dependencies; the caller passes a
 * zlib `deflate` (e.g. node:zlib deflateSync) for PNG encoding. Deterministic.
 */
import {
  DEFAULT_OVERRIDES,
  type ChordEvent,
  type LyricLine,
  type MelodyNote,
  type PeaksResponse,
  type Score,
  type Section,
  type Song,
  type SpectrogramMeta,
  type StageName,
  type StageState,
} from '../../score/types';
import { fracToFreq } from '../spectrogram';

export const DEMO_STEMS = ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other'] as const;

export interface DemoSongOptions {
  id?: string;
  title?: string;
  bpm?: number;
  /** Synthesis sample rate (the reported rate is always 44100, like audio.wav). */
  rate?: number;
  seed?: number;
}

export interface DemoSong {
  song: Song;
  score: Score;
  rate: number;
  stems: Record<string, Float32Array[]>;
  mix: Float32Array[];
}

interface PlanSection {
  label: string;
  bars: number;
  chords: string[];
  energy: number;
  vocals: boolean;
}

const PLAN: PlanSection[] = [
  { label: 'Intro', bars: 4, chords: ['C', 'Am', 'F', 'G'], energy: 0.45, vocals: false },
  { label: 'Verse 1', bars: 16, chords: ['C', 'G', 'Am', 'F'], energy: 0.62, vocals: true },
  { label: 'Chorus', bars: 8, chords: ['F', 'G', 'C', 'Am', 'F', 'G', 'C', 'C'], energy: 1, vocals: true },
  { label: 'Verse 2', bars: 16, chords: ['C', 'G', 'Am', 'F'], energy: 0.66, vocals: true },
  { label: 'Chorus', bars: 8, chords: ['F', 'G', 'C', 'Am', 'F', 'G', 'C', 'C'], energy: 1, vocals: true },
  { label: 'Bridge', bars: 8, chords: ['Am', 'Em', 'F', 'G', 'Am', 'Em', 'Dm7', 'G7'], energy: 0.55, vocals: false },
  { label: 'Chorus', bars: 8, chords: ['F', 'G', 'C', 'Am', 'F', 'G', 'C', 'C'], energy: 1, vocals: true },
  { label: 'Outro', bars: 4, chords: ['C', 'F', 'C', 'C'], energy: 0.4, vocals: false },
];

const CHORDS: Record<string, { root: string; pc: number; quality: string; tones: number[]; simple: string }> = {
  C: { root: 'C', pc: 0, quality: 'maj', tones: [0, 4, 7], simple: 'C' },
  G: { root: 'G', pc: 7, quality: 'maj', tones: [7, 11, 2], simple: 'G' },
  Am: { root: 'A', pc: 9, quality: 'min', tones: [9, 0, 4], simple: 'Am' },
  F: { root: 'F', pc: 5, quality: 'maj', tones: [5, 9, 0], simple: 'F' },
  Em: { root: 'E', pc: 4, quality: 'min', tones: [4, 7, 11], simple: 'Em' },
  Dm7: { root: 'D', pc: 2, quality: 'min7', tones: [2, 5, 9, 0], simple: 'Dm' },
  G7: { root: 'G', pc: 7, quality: '7', tones: [7, 11, 2, 5], simple: 'G' },
};

const WORDS = (
  'when the night comes falling down I will hold the light for you ' +
  'every road we wander leads me back to where the river bends ' +
  'and the city hums a song that only we can hear tonight ' +
  'so take my hand and run with me until the morning finds us here ' +
  'we were young and we were reckless chasing echoes through the rain ' +
  'all the voices in the static calling out your name again'
).split(' ');

/** mulberry32: small deterministic PRNG. */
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

const TABLE_SIZE = 4096;
const SINE = new Float32Array(TABLE_SIZE + 1);
for (let i = 0; i <= TABLE_SIZE; i++) SINE[i] = Math.sin((2 * Math.PI * i) / TABLE_SIZE);

function midiHz(m: number): number {
  return 440 * 2 ** ((m - 69) / 12);
}

/** Add `harmonics` (amplitude per harmonic) of a tone with an exponential decay into `out`. */
function addTone(
  out: Float32Array,
  rate: number,
  start: number,
  dur: number,
  hz: number,
  amp: number,
  harmonics: number[],
  decay: number,
  attack = 0.005,
  vibrato = 0,
) {
  const s0 = Math.max(0, Math.floor(start * rate));
  const s1 = Math.min(out.length, Math.floor((start + dur) * rate));
  const release = Math.min(0.08, dur * 0.3);
  const phases = new Float64Array(harmonics.length);
  for (let s = s0; s < s1; s++) {
    const t = (s - s0) / rate;
    let env = Math.exp(-t / decay);
    if (t < attack) env *= t / attack;
    const left = dur - t;
    if (left < release) env *= Math.max(0, left / release);
    const f = vibrato > 0 && t > 0.15 ? hz * 2 ** ((vibrato * Math.sin(2 * Math.PI * 5.5 * t)) / 12) : hz;
    let v = 0;
    for (let h = 0; h < harmonics.length; h++) {
      const fh = f * (h + 1);
      if (fh >= rate / 2) break;
      phases[h] = (phases[h] + fh / rate) % 1;
      v += harmonics[h] * SINE[(phases[h] * TABLE_SIZE) | 0];
    }
    out[s] += v * env * amp;
  }
}

/** Karplus–Strong plucked string. */
function addPluck(out: Float32Array, rate: number, start: number, dur: number, hz: number, amp: number, rand: () => number) {
  const n = Math.max(2, Math.round(rate / hz));
  const buf = new Float32Array(n);
  for (let i = 0; i < n; i++) buf[i] = rand() * 2 - 1;
  const s0 = Math.max(0, Math.floor(start * rate));
  const s1 = Math.min(out.length, Math.floor((start + dur) * rate));
  let idx = 0;
  for (let s = s0; s < s1; s++) {
    const next = (idx + 1) % n;
    const v = buf[idx];
    buf[idx] = 0.4985 * (v + buf[next]);
    idx = next;
    const t = (s - s0) / rate;
    const fade = t > dur - 0.05 ? Math.max(0, (dur - t) / 0.05) : 1;
    out[s] += v * amp * fade;
  }
}

function addNoiseBurst(
  out: Float32Array,
  rate: number,
  start: number,
  dur: number,
  amp: number,
  decay: number,
  rand: () => number,
  highpass: boolean,
) {
  const s0 = Math.max(0, Math.floor(start * rate));
  const s1 = Math.min(out.length, Math.floor((start + dur) * rate));
  let prev = 0;
  for (let s = s0; s < s1; s++) {
    const t = (s - s0) / rate;
    const w = rand() * 2 - 1;
    const v = highpass ? w - prev : w;
    prev = w;
    out[s] += v * amp * Math.exp(-t / decay);
  }
}

function addKick(out: Float32Array, rate: number, start: number, amp: number) {
  const s0 = Math.max(0, Math.floor(start * rate));
  const s1 = Math.min(out.length, s0 + Math.floor(0.38 * rate));
  let phase = 0;
  for (let s = s0; s < s1; s++) {
    const t = (s - s0) / rate;
    const f = 48 + 110 * Math.exp(-t / 0.028);
    phase = (phase + f / rate) % 1;
    out[s] += SINE[(phase * TABLE_SIZE) | 0] * amp * Math.exp(-t / 0.2) * Math.min(1, t / 0.002);
  }
}

export function buildDemoSong(opts: DemoSongOptions = {}): DemoSong {
  const id = opts.id ?? 'demo-night-river-a1b2c3';
  const title = opts.title ?? 'Night River';
  const bpm = opts.bpm ?? 96;
  const rate = opts.rate ?? 22050;
  const rand = rng(opts.seed ?? 7);
  const beat = 60 / bpm;
  const barDur = beat * 4;
  const t0 = 0.42; // first downbeat: real songs rarely start exactly at 0
  const totalBars = PLAN.reduce((n, s) => n + s.bars, 0);
  const duration = Math.round((t0 + totalBars * barDur + 2.6) * 1000) / 1000;
  const n = Math.ceil(duration * rate);

  const mono: Record<string, Float32Array> = {};
  for (const s of DEMO_STEMS) mono[s] = new Float32Array(n);
  const hatR = new Float32Array(n); // hats are panned, so drums get a stereo part

  // ---- score skeleton --------------------------------------------------------
  const PPQ = 480;
  const barTicks = PPQ * 4;
  const bars: Score['bars'] = [];
  for (let i = 0; i < totalBars; i++) {
    const start = t0 + i * barDur;
    bars.push({
      index: i,
      tick: i * barTicks,
      ticks: barTicks,
      start_s: start,
      end_s: start + barDur,
      beats_s: [0, 1, 2, 3].map((b) => start + b * beat),
      pickup: false,
    });
  }
  const sections: Section[] = [];
  const chords: ChordEvent[] = [];
  const melody: MelodyNote[] = [];
  const lyrics: LyricLine[] = [];
  let wordIdx = 0;

  let bar = 0;
  for (const sec of PLAN) {
    sections.push({
      label: sec.label,
      start_bar: bar,
      end_bar: bar + sec.bars,
      start_s: bars[bar].start_s,
      end_s: bars[bar + sec.bars - 1].end_s,
    });
    let line: LyricLine | null = null;
    for (let b = 0; b < sec.bars; b++, bar++) {
      const barStart = bars[bar].start_s;
      const name = sec.chords[b % sec.chords.length];
      const ch = CHORDS[name];
      const fade = sec.label === 'Outro' ? 1 - b / sec.bars : 1;
      const e = sec.energy * fade;
      const lastBar = bar === totalBars - 1;

      // Chords: one per bar (merge repeats like the score builder does).
      const prev = chords[chords.length - 1];
      if (prev && prev.symbol === name && Math.abs(prev.end_s - barStart) < 1e-6) {
        prev.end_s = barStart + barDur;
        prev.dur += barTicks;
      } else {
        chords.push({
          tick: bars[bar].tick,
          dur: barTicks,
          start_s: barStart,
          end_s: barStart + barDur,
          symbol: name,
          root: ch.root,
          quality: ch.quality,
          bass: null,
          simple: ch.simple,
          confidence: Math.round((0.55 + rand() * 0.42) * 100) / 100,
        });
      }

      // Drums.
      for (let q = 0; q < 4; q++) {
        const t = barStart + q * beat;
        if (sec.label === 'Intro' && b < 2) {
          if (q === 0) addKick(mono.drums, rate, t, 0.55 * e);
        } else {
          if (q === 0 || q === 2) addKick(mono.drums, rate, t, 0.9 * e);
          if (sec.energy >= 1 && q === 2) addKick(mono.drums, rate, t + beat / 2, 0.6 * e);
          if (q === 1 || q === 3) {
            addNoiseBurst(mono.drums, rate, t, 0.22, 0.55 * e, 0.07, rand, false);
            addTone(mono.drums, rate, t, 0.12, 190, 0.35 * e, [1, 0.3], 0.05);
          }
        }
        const sub = sec.energy >= 1 ? 4 : 2;
        for (let k = 0; k < sub; k++) {
          addNoiseBurst(hatR, rate, t + (k * beat) / sub, 0.07, (k % 2 ? 0.12 : 0.2) * e, 0.022, rand, true);
        }
      }

      // Bass: root in 8ths with a fifth on the last 8th.
      const root = 28 + ((ch.pc - 4 + 12) % 12); // E1..D#2
      if (!(sec.label === 'Intro' && b < 2)) {
        for (let k = 0; k < 8; k++) {
          const m = k === 7 ? root + 7 : root;
          addTone(mono.bass, rate, barStart + (k * beat) / 2, beat / 2 - 0.02, midiHz(m), 0.32 * Math.max(0.5, e), [1, 0.55, 0.25, 0.12], 0.6);
        }
      }

      // Guitar: strums on 1, 2&, 4 (voicing across three octaves).
      const voicing = [ch.tones[0] + 40, ch.tones[1] + 52, ch.tones[2] + 52, ch.tones[0] + 52, ch.tones[1] + 64, ch.tones[2] + 64]
        .map((m) => (m > 76 ? m - 12 : m));
      for (const off of [0, 1.5, 3]) {
        const t = barStart + off * beat;
        voicing.forEach((m, i) => addPluck(mono.guitar, rate, t + i * 0.011, 1.1, midiHz(m), 0.26 * e, rand));
      }

      // Piano: block chord on the downbeat, arpeggio in the verses.
      const pianoTones = ch.tones.map((pc) => 60 + pc);
      for (const m of pianoTones) addTone(mono.piano, rate, barStart, barDur * 0.95, midiHz(m), 0.11 * e, [1, 0.45, 0.2, 0.08], 0.9);
      if (sec.label.startsWith('Verse')) {
        for (let k = 0; k < 8; k++) {
          const m = 72 + ch.tones[k % ch.tones.length];
          addTone(mono.piano, rate, barStart + (k * beat) / 2, beat * 0.9, midiHz(m), 0.06 * e, [1, 0.35, 0.12], 0.35);
        }
      }

      // Pad in choruses and the bridge (soft attack, wide spectrum).
      if (sec.energy >= 1 || sec.label === 'Bridge') {
        for (const pc of ch.tones) {
          addTone(mono.other, rate, barStart, barDur, midiHz(48 + pc), 0.085 * e, [1, 0.5, 0.33, 0.25, 0.2, 0.16], 6, 0.35);
        }
      }

      // Vocals + melody + lyrics (two-bar lines).
      if (sec.vocals && !lastBar) {
        if (b % 2 === 0) {
          line = { start_s: barStart, end_s: barStart, text: '', words: [] };
          lyrics.push(line);
        }
        const rhythm = b % 2 === 0 ? [0, 1, 1.5, 2, 3] : [0, 0.5, 1, 2];
        rhythm.forEach((pos, k) => {
          const next = rhythm[k + 1] ?? 4;
          const durBeats = Math.min(next - pos, 1.5) * 0.92;
          const start = barStart + pos * beat;
          const end = start + durBeats * beat;
          const pcs = [...ch.tones, 2, 5];
          const pc = pcs[Math.floor(rand() * (k === 0 ? ch.tones.length : pcs.length))];
          let midi = 60 + pc;
          if (midi < 62 && sec.energy >= 1) midi += 12;
          const word = WORDS[wordIdx++ % WORDS.length];
          addTone(mono.vocals, rate, start, end - start, midiHz(midi), 0.34 * Math.max(0.6, e), [1, 0.6, 0.42, 0.18, 0.1, 0.05], 3, 0.03, 0.25);
          addNoiseBurst(mono.vocals, rate, start, 0.05, 0.02, 0.02, rand, true);
          const tick = bars[bar].tick + Math.round(pos * PPQ);
          melody.push({
            tick,
            dur: Math.max(120, Math.round((durBeats * PPQ) / 120) * 120),
            midi,
            start_s: start,
            end_s: end,
            cents: Math.round((rand() - 0.5) * 30),
            lyric: word,
            confidence: Math.round((0.6 + rand() * 0.38) * 100) / 100,
          });
          if (line) {
            line.words.push({ text: word, start_s: start, end_s: end, tick, confidence: Math.round((0.45 + rand() * 0.53) * 100) / 100 });
            line.end_s = end;
            line.text = line.words.map((w) => w.text).join(' ');
          }
        });
      }
    }
  }

  // ---- mix down -------------------------------------------------------------
  const pan: Record<string, [number, number]> = {
    vocals: [1, 1],
    drums: [1, 1],
    bass: [1, 1],
    guitar: [1, 0.55],
    piano: [0.6, 1],
    other: [0.9, 0.8],
  };
  const stems: Record<string, Float32Array[]> = {};
  for (const s of DEMO_STEMS) {
    const l = new Float32Array(n);
    const r = new Float32Array(n);
    const src = mono[s];
    const [gl, gr] = pan[s];
    for (let i = 0; i < n; i++) {
      l[i] = src[i] * gl;
      r[i] = src[i] * gr;
    }
    if (s === 'drums') {
      for (let i = 0; i < n; i++) {
        l[i] += hatR[i] * 0.7;
        r[i] += hatR[i];
      }
    }
    stems[s] = [l, r];
  }
  const mixL = new Float32Array(n);
  const mixR = new Float32Array(n);
  for (const s of DEMO_STEMS) {
    const [l, r] = stems[s];
    for (let i = 0; i < n; i++) {
      mixL[i] += l[i];
      mixR[i] += r[i];
    }
  }
  let peak = 1e-9;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(mixL[i]), Math.abs(mixR[i]));
  // Master like a modern record: normalise, then soft-clip for a dense, loud waveform.
  const gain = 1 / peak;
  const drive = 1.35;
  const norm = Math.tanh(drive);
  for (let i = 0; i < n; i++) {
    mixL[i] = (Math.tanh(drive * mixL[i] * gain) / norm) * 0.97;
    mixR[i] = (Math.tanh(drive * mixR[i] * gain) / norm) * 0.97;
  }
  for (const s of DEMO_STEMS) {
    for (const ch of stems[s]) for (let i = 0; i < n; i++) ch[i] = Math.max(-1, Math.min(1, ch[i] * gain * 1.6));
  }

  const now = '2026-11-12T10:00:00Z';
  const song: Song = {
    id,
    title,
    artist: 'The Overtones',
    filename: `${title.toLowerCase().replace(/\s+/g, '_')}.wav`,
    created_at: now,
    duration_s: duration,
    sample_rate: 44100,
    channels: 2,
    size_bytes: Math.round(duration * 44100 * 4),
    status: 'ready',
    stages: allStages('done', now),
    stems: [...DEMO_STEMS],
    has_score: true,
    options: { quality: 'best', language: 'en' },
    overrides: { ...DEFAULT_OVERRIDES },
  };
  const score: Score = {
    version: 1,
    song_id: id,
    title,
    duration_s: duration,
    ppq: 480,
    time_signature: { numerator: 4, denominator: 4 },
    tempo_bpm: bpm,
    key: { tonic: 'C', mode: 'major', fifths: 0, confidence: 0.82 },
    bars,
    sections,
    chords,
    melody,
    lyrics,
    parts: {},
    sources: { rhythm: 'demo', harmony: 'demo', melody: 'demo', lyrics: 'demo' },
    warnings: [],
  };
  return { song, score, rate, stems, mix: [mixL, mixR] };
}

const STAGES: StageName[] = ['ingest', 'rhythm', 'separate', 'harmony', 'melody', 'lyrics', 'notes', 'score'];

export function stageState(status: StageState['status'], finishedAt: string | null, progress = status === 'done' ? 1 : 0): StageState {
  return {
    status,
    progress,
    message: null,
    started_at: status === 'pending' ? null : finishedAt,
    finished_at: status === 'done' ? finishedAt : null,
    error: null,
    model: null,
  };
}

export function allStages(status: StageState['status'], at: string): Record<StageName, StageState> {
  return Object.fromEntries(STAGES.map((s) => [s, stageState(status, at)])) as Record<StageName, StageState>;
}

// --------------------------------------------------------------------------- //
// Backend payloads
// --------------------------------------------------------------------------- //

export function toBase64(bytes: Uint8Array): string {
  const B = (globalThis as { Buffer?: { from(b: Uint8Array): { toString(enc: string): string } } }).Buffer;
  if (B) return B.from(bytes).toString('base64');
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Peaks in the backend format: int8 [min, max] per bin per channel, bin-major. */
export function peaksFor(channels: Float32Array[], rate: number, samplesPerBin = 256, reportedRate = 44100): PeaksResponse {
  const c = channels.length;
  const binLen = (samplesPerBin * rate) / reportedRate; // in synthesis samples
  const n = channels[0].length;
  const bins = Math.ceil(n / binLen);
  const out = new Int8Array(bins * c * 2);
  for (let b = 0; b < bins; b++) {
    const s0 = Math.floor(b * binLen);
    const s1 = Math.min(n, Math.max(s0 + 1, Math.floor((b + 1) * binLen)));
    for (let ch = 0; ch < c; ch++) {
      const d = channels[ch];
      let mn = 1;
      let mx = -1;
      for (let s = s0; s < s1; s++) {
        const v = d[s];
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
      const o = (b * c + ch) * 2;
      // Same encoding as the backend (media.compute_peaks): sample × 128, rounded outward, clipped.
      out[o] = Math.max(-128, Math.min(127, Math.floor(mn * 128)));
      out[o + 1] = Math.max(-128, Math.min(127, Math.ceil(mx * 128)));
    }
  }
  return {
    sample_rate: reportedRate,
    samples_per_bin: samplesPerBin,
    channels: c,
    length: bins,
    data: toBase64(new Uint8Array(out.buffer)),
  };
}

// Magma colour map control points (matplotlib), interpolated to 256 entries.
const MAGMA: [number, number, number][] = [
  [0, 0, 4], [20, 14, 54], [59, 15, 112], [100, 26, 128], [140, 41, 129], [183, 55, 121],
  [222, 73, 104], [247, 112, 92], [254, 159, 109], [254, 207, 146], [252, 253, 191],
];
const MAGMA_LUT = (() => {
  const lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const x = (i / 255) * (MAGMA.length - 1);
    const k = Math.min(MAGMA.length - 2, Math.floor(x));
    const f = x - k;
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = Math.round(MAGMA[k][c] + (MAGMA[k + 1][c] - MAGMA[k][c]) * f);
  }
  return lut;
})();

function fft(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

export interface SpectrogramTiles {
  meta: SpectrogramMeta;
  /** RGB pixels per tile, rows top (f_max) to bottom (f_min). */
  tiles: { width: number; height: number; rgb: Uint8Array }[];
}

/** STFT of a mono signal rendered like the backend: log-frequency rows, magma colours. */
export function spectrogramFor(
  mono: Float32Array,
  rate: number,
  opts: { pxPerSecond?: number; height?: number; tileWidth?: number; fMin?: number; fMax?: number; fftSize?: number } = {},
): SpectrogramTiles {
  const pps = opts.pxPerSecond ?? 40;
  const H = opts.height ?? 256;
  const tileWidth = opts.tileWidth ?? 512;
  const fMin = opts.fMin ?? 30;
  const fMax = Math.min(opts.fMax ?? 11000, rate / 2);
  const N = opts.fftSize ?? 1024;
  const duration = mono.length / rate;
  const cols = Math.ceil(duration * pps);
  const meta: SpectrogramMeta = {
    px_per_second: pps,
    tile_width: tileWidth,
    height: H,
    f_min: fMin,
    f_max: fMax,
    scale: 'log',
    tiles: Math.ceil(cols / tileWidth),
  };
  // Row r covers [lo, hi) in FFT bins.
  const binHz = rate / N;
  const rowLo = new Float64Array(H);
  const rowHi = new Float64Array(H);
  for (let r = 0; r < H; r++) {
    const top = fracToFreq(1 - r / H, meta);
    const bottom = fracToFreq(1 - (r + 1) / H, meta);
    rowLo[r] = bottom / binHz;
    rowHi[r] = top / binHz;
  }
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  const db = new Float32Array(cols * H);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const mag = new Float64Array(N / 2 + 1);
  let maxDb = -Infinity;
  for (let c = 0; c < cols; c++) {
    const centre = Math.round(((c + 0.5) / pps) * rate);
    for (let i = 0; i < N; i++) {
      const s = centre - N / 2 + i;
      re[i] = s >= 0 && s < mono.length ? mono[s] * win[i] : 0;
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 0; k <= N / 2; k++) mag[k] = Math.hypot(re[k], im[k]);
    for (let r = 0; r < H; r++) {
      const lo = rowLo[r];
      const hi = rowHi[r];
      let v: number;
      if (hi - lo < 1) {
        const p = (lo + hi) / 2;
        const k = Math.min(N / 2 - 1, Math.floor(p));
        const f = p - k;
        v = mag[k] * (1 - f) + mag[k + 1] * f;
      } else {
        v = 0;
        for (let k = Math.floor(lo); k <= Math.min(N / 2, Math.ceil(hi)); k++) v = Math.max(v, mag[k]);
      }
      const d = 20 * Math.log10(v + 1e-9);
      db[c * H + r] = d;
      if (d > maxDb) maxDb = d;
    }
  }
  const range = 90;
  const floor = maxDb - range;
  const tiles: SpectrogramTiles['tiles'] = [];
  for (let t = 0; t < meta.tiles; t++) {
    const c0 = t * tileWidth;
    const w = Math.min(tileWidth, cols - c0);
    const rgb = new Uint8Array(w * H * 3);
    for (let r = 0; r < H; r++) {
      for (let x = 0; x < w; x++) {
        const v = Math.min(1, Math.max(0, (db[(c0 + x) * H + r] - floor) / range));
        const li = Math.round(v ** 1.45 * 255) * 3;
        const o = (r * w + x) * 3;
        rgb[o] = MAGMA_LUT[li];
        rgb[o + 1] = MAGMA_LUT[li + 1];
        rgb[o + 2] = MAGMA_LUT[li + 2];
      }
    }
    tiles.push({ width: w, height: H, rgb });
  }
  return { meta, tiles };
}

// ---- PNG and WAV encoders -------------------------------------------------- //

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** Encode 8-bit RGB pixels as a PNG. `deflate` must produce a zlib stream (e.g. node:zlib deflateSync). */
export function encodePng(width: number, height: number, rgb: Uint8Array, deflate: (data: Uint8Array) => Uint8Array): Uint8Array {
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width * 3)] = 0; // filter: none
    raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * (1 + width * 3) + 1);
  }
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflate(raw)),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** 16-bit PCM WAV, optionally decimated by an integer factor (pair averaging) to keep tests light. */
export function encodeWav(channels: Float32Array[], rate: number, decimate = 1): Uint8Array {
  const c = channels.length;
  const n = Math.floor(channels[0].length / decimate);
  const outRate = Math.round(rate / decimate);
  const bytes = new Uint8Array(44 + n * c * 2);
  const v = new DataView(bytes.buffer);
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) bytes[o + i] = s.charCodeAt(i);
  };
  str(0, 'RIFF');
  v.setUint32(4, 36 + n * c * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, c, true);
  v.setUint32(24, outRate, true);
  v.setUint32(28, outRate * c * 2, true);
  v.setUint16(32, c * 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, n * c * 2, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let ch = 0; ch < c; ch++) {
      let s = 0;
      for (let k = 0; k < decimate; k++) s += channels[ch][i * decimate + k];
      const x = Math.max(-1, Math.min(1, s / decimate));
      v.setInt16(o, Math.round(x * 32767), true);
      o += 2;
    }
  }
  return bytes;
}
