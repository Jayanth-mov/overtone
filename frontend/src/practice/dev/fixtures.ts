/**
 * Synthetic songs, scores and WAV files for practice-mode tests and the dev
 * harness. Pure TypeScript (no DOM), so Playwright specs can import it in Node.
 */
import { PPQ, STAGE_ORDER, type Score, type Song, type StageName, type StageState } from '../../score/types';

export interface FixtureNote {
  /** Beat index from the start of bar 0 (fractional allowed). */
  beat: number;
  beats: number;
  midi: number;
  lyric?: string | null;
  confidence?: number;
}

export interface FixtureOptions {
  id?: string;
  title?: string;
  bpm?: number;
  bars?: number;
  /** One chord symbol per bar (repeated if shorter). */
  chords?: string[];
  melody?: FixtureNote[];
  sections?: { label: string; startBar: number; endBar: number }[];
  /** Left-hand notes for the piano part (beats). */
  pianoLeft?: FixtureNote[];
}

const CHORD_PARTS: Record<string, { root: string; quality: string; simple: string }> = {};
function chordInfo(symbol: string) {
  if (CHORD_PARTS[symbol]) return CHORD_PARTS[symbol];
  const m = /^([A-G][#b]?)(.*)$/.exec(symbol);
  const root = m ? m[1] : 'C';
  const rest = m ? m[2] : '';
  const quality = rest.startsWith('m') && !rest.startsWith('maj') ? (rest.includes('7') ? 'min7' : 'min') : rest.includes('7') ? '7' : 'maj';
  return (CHORD_PARTS[symbol] = { root, quality, simple: `${root}${quality.startsWith('min') ? 'm' : ''}` });
}

function doneStage(): StageState {
  return { status: 'done', progress: 1, message: null, started_at: null, finished_at: '2026-11-12T10:00:00Z', error: null, model: 'fixture' };
}

export function fixtureSong(id: string, durationS: number, stems: string[] = ['vocals', 'drums', 'bass', 'other'], title = 'Practice Fixture'): Song {
  const stages = Object.fromEntries(STAGE_ORDER.map((s) => [s, doneStage()])) as Record<StageName, StageState>;
  return {
    id,
    title,
    artist: 'Overtone',
    filename: `${id}.wav`,
    created_at: '2026-11-12T10:00:00Z',
    duration_s: durationS,
    sample_rate: 44100,
    channels: 2,
    size_bytes: Math.round(durationS * 44100 * 4),
    status: 'ready',
    stages,
    stems,
    has_score: true,
    options: { quality: 'fast', language: 'en' },
    overrides: { tempo_multiplier: 1, downbeat_shift: 0, beats_per_bar: null, key: null, chord_edits: [], lyric_edits: [] },
  };
}

/** A complete Score on a steady 4/4 grid. */
export function fixtureScore(opts: FixtureOptions = {}): Score {
  const id = opts.id ?? 'fixture';
  const bpm = opts.bpm ?? 100;
  const nBars = opts.bars ?? 12;
  const spb = 60 / bpm;
  const beatS = (b: number) => b * spb;
  const tick = (b: number) => Math.round(b * PPQ);
  const bars = Array.from({ length: nBars }, (_, i) => ({
    index: i,
    tick: i * 4 * PPQ,
    ticks: 4 * PPQ,
    start_s: beatS(i * 4),
    end_s: beatS(i * 4 + 4),
    beats_s: [0, 1, 2, 3].map((k) => beatS(i * 4 + k)),
    pickup: false,
  }));
  const chordList = opts.chords ?? ['C'];
  const chords = bars.map((b, i) => {
    const symbol = chordList[i % chordList.length];
    const info = chordInfo(symbol);
    return {
      tick: b.tick,
      dur: b.ticks,
      start_s: b.start_s,
      end_s: b.end_s,
      symbol,
      root: info.root,
      quality: info.quality,
      bass: null,
      simple: info.simple,
      confidence: 0.9,
    };
  });
  const melodyNotes = opts.melody ?? [];
  const melody = melodyNotes.map((n) => ({
    tick: tick(n.beat),
    dur: tick(n.beats),
    midi: n.midi,
    start_s: beatS(n.beat),
    end_s: beatS(n.beat + n.beats),
    cents: 0,
    lyric: n.lyric ?? null,
    confidence: n.confidence ?? 0.9,
  }));
  // Lyric lines: one per bar that has sung words.
  const lyrics: Score['lyrics'] = [];
  const byBar = new Map<number, typeof melody>();
  for (const m of melody) {
    const bar = Math.floor(m.tick / (4 * PPQ));
    if (!m.lyric || m.lyric === '_') continue;
    byBar.set(bar, [...(byBar.get(bar) ?? []), m]);
  }
  const lineBars = [...byBar.keys()].sort((a, b) => a - b);
  for (let i = 0; i < lineBars.length; i += 2) {
    const notes = [...(byBar.get(lineBars[i]) ?? []), ...(byBar.get(lineBars[i + 1]) ?? [])];
    const words: Score['lyrics'][number]['words'] = [];
    let cur: { text: string; start_s: number; end_s: number; tick: number } | null = null;
    for (const n of notes) {
      const syl = (n.lyric ?? '').replace(/-$/, '');
      if (!cur) cur = { text: syl, start_s: n.start_s, end_s: n.end_s, tick: n.tick };
      else {
        cur.text += syl;
        cur.end_s = n.end_s;
      }
      if (!(n.lyric ?? '').endsWith('-')) {
        words.push({ ...cur, confidence: 0.9 });
        cur = null;
      }
    }
    if (cur) words.push({ ...cur, confidence: 0.9 });
    if (words.length) {
      lyrics.push({ start_s: words[0].start_s, end_s: words[words.length - 1].end_s, text: words.map((w) => w.text).join(' '), words });
    }
  }
  const sections = (opts.sections ?? [{ label: 'Song', startBar: 0, endBar: nBars }]).map((s) => ({
    label: s.label,
    start_bar: s.startBar,
    end_bar: s.endBar,
    start_s: bars[s.startBar].start_s,
    end_s: bars[Math.min(nBars, s.endBar) - 1].end_s,
  }));
  const left = (opts.pianoLeft ?? []).map((n) => ({
    tick: tick(n.beat),
    dur: tick(n.beats),
    midi: n.midi,
    velocity: 80,
    start_s: beatS(n.beat),
    end_s: beatS(n.beat + n.beats),
  }));
  const right = melody.map((m) => ({ tick: m.tick, dur: m.dur, midi: m.midi, velocity: 90, start_s: m.start_s, end_s: m.end_s }));
  const duration = bars[nBars - 1].end_s;
  return {
    version: 1,
    song_id: id,
    title: opts.title ?? 'Practice Fixture',
    duration_s: duration,
    ppq: 480,
    time_signature: { numerator: 4, denominator: 4 },
    tempo_bpm: bpm,
    key: { tonic: 'C', mode: 'major', fifths: 0, confidence: 0.8 },
    bars,
    sections,
    chords,
    melody,
    lyrics,
    parts: { piano: [...right, ...left].sort((a, b) => a.tick - b.tick || a.midi - b.midi) },
    sources: { melody: 'fixture' },
    warnings: [],
  };
}

/** A small pop song in C for the dev harness and screenshots. */
export function demoScore(id = 'demo-song'): Score {
  const words: [number, number, number, string][] = [
    // beat, length (beats), midi, syllable — verse (bars 2-5)
    [8, 1, 64, 'Sing'], [9, 1, 64, 'a-'], [10, 1, 67, 'long'], [11, 1, 69, 'with'],
    [12, 2, 67, 'me'], [14, 1, 64, 'to-'], [15, 1, 62, 'night'],
    [16, 1, 60, 'Ev-'], [17, 1, 62, 'ery'], [18, 1, 64, 'note'], [19, 1, 65, 'is'],
    [20, 3, 64, 'right'],
    // chorus (bars 6-9)
    [24, 1, 72, 'Oh'], [25, 1, 71, 'the'], [26, 2, 69, 'light'], [28, 1, 67, 'is'], [29, 1, 69, 'shin-'],
    [30, 2, 71, 'ing'], [32, 1, 72, 'all'], [33, 1, 74, 'a-'], [34, 2, 76, 'round'],
    [36, 1, 74, 'we'], [37, 1, 72, 'sing'], [38, 2, 71, 'out'], [40, 4, 72, 'loud'],
  ];
  const melody: FixtureNote[] = words.map(([beat, beats, midi, lyric]) => ({
    beat,
    beats: beats - 0.1,
    midi,
    lyric: lyric.endsWith('-') ? lyric : lyric,
  }));
  const chords = ['C', 'G', 'Am', 'F', 'C', 'G', 'F', 'G', 'Em', 'Am', 'F', 'C'];
  const roots: Record<string, number> = { C: 48, G: 43, Am: 45, F: 41, Em: 40 };
  const pianoLeft: FixtureNote[] = chords.flatMap((c, bar) => [
    { beat: bar * 4, beats: 1.9, midi: roots[c] },
    { beat: bar * 4 + 2, beats: 1.9, midi: roots[c] + 7 },
  ]);
  return fixtureScore({
    id,
    title: 'Demo Song',
    bpm: 100,
    bars: 12,
    chords,
    melody,
    pianoLeft,
    sections: [
      { label: 'Intro', startBar: 0, endBar: 2 },
      { label: 'Verse', startBar: 2, endBar: 6 },
      { label: 'Chorus', startBar: 6, endBar: 10 },
      { label: 'Outro', startBar: 10, endBar: 12 },
    ],
  });
}

// --------------------------------------------------------------------------- //
// WAV helpers
// --------------------------------------------------------------------------- //

/** 16-bit PCM mono WAV bytes. */
export function wavBytes(samples: Float32Array | Float64Array, sampleRate: number): Uint8Array {
  const n = samples.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  v.setUint32(4, 36 + n * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), true);
  return new Uint8Array(buf);
}

/** A voice-like harmonic tone at `midi` (with a gentle vibrato) for `seconds`. */
export function voiceTone(midi: number, seconds: number, sampleRate = 48000, level = 0.3): Float32Array {
  const n = Math.round(seconds * sampleRate);
  const out = new Float32Array(n);
  const harm = [1, 0.6, 0.35, 0.25, 0.12, 0.08];
  const norm = harm.reduce((a, b) => a + b, 0);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const f = 440 * 2 ** ((midi - 69 + 0.15 * Math.sin(2 * Math.PI * 5.2 * t)) / 12);
    phase += (2 * Math.PI * f) / sampleRate;
    let s = 0;
    for (let h = 0; h < harm.length; h++) s += harm[h] * Math.sin((h + 1) * phase);
    out[i] = (level * s) / norm;
  }
  // Short fades so the loop point does not click.
  const fade = Math.round(0.01 * sampleRate);
  for (let i = 0; i < fade; i++) {
    out[i] *= i / fade;
    out[n - 1 - i] *= i / fade;
  }
  return out;
}

/** A strummed guitar chord (the given MIDI notes) repeating every `everySec`. */
export function strumLoop(midis: number[], seconds: number, everySec = 1, sampleRate = 48000, level = 0.35): Float32Array {
  const n = Math.round(seconds * sampleRate);
  const out = new Float32Array(n);
  midis.forEach((m, k) => {
    const f0 = 440 * 2 ** ((m - 69) / 12);
    for (let start = 0; start < seconds; start += everySec) {
      const s0 = Math.round((start + k * 0.012) * sampleRate);
      for (let h = 1; h <= 10; h++) {
        const f = h * f0;
        if (f > sampleRate / 2 - 500) break;
        const a = (Math.abs(Math.sin(Math.PI * h * 0.2)) / h) * (0.6 + 0.4 * ((m * 7 + h) % 5) / 5);
        const w = (2 * Math.PI * f) / sampleRate;
        const decay = 1.6 + h * 0.6;
        const len = Math.min(n - s0, Math.round(everySec * sampleRate));
        for (let i = 0; i < len; i++) out[s0 + i] += a * Math.exp((-decay * i) / sampleRate) * Math.sin(w * i);
      }
    }
  });
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(out[i]));
  for (let i = 0; i < n; i++) out[i] = (out[i] / (peak || 1)) * level;
  return out;
}

export function silence(seconds: number, sampleRate = 44100): Float32Array {
  return new Float32Array(Math.round(seconds * sampleRate));
}

// --------------------------------------------------------------------------- //
// Demo audio: a tiny synth rendering of a fixture score, per stem
// --------------------------------------------------------------------------- //

function addTone(out: Float32Array, sr: number, start: number, end: number, midi: number, amp: number, harmonics: number[]): void {
  const f0 = 440 * 2 ** ((midi - 69) / 12);
  const s0 = Math.max(0, Math.round(start * sr));
  const s1 = Math.min(out.length, Math.round(end * sr));
  const attack = Math.round(0.015 * sr);
  const release = Math.round(0.06 * sr);
  for (let i = s0; i < s1; i++) {
    const k = i - s0;
    const env = Math.min(1, k / attack) * Math.min(1, (s1 - i) / release) * Math.exp(-0.6 * (k / sr));
    let v = 0;
    for (let h = 0; h < harmonics.length; h++) v += harmonics[h] * Math.sin((2 * Math.PI * f0 * (h + 1) * k) / sr);
    out[i] += amp * env * v;
  }
}

const NOTE_PC: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
function chordMidis(symbol: string): number[] {
  const m = /^([A-G])([#b]?)(m?)/.exec(symbol);
  if (!m) return [];
  const root = 48 + NOTE_PC[m[1]] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0);
  return [root, root + (m[3] ? 3 : 4), root + 7];
}

/** Render one stem ('mix' = everything) of a fixture score as mono audio. */
export function renderDemoStem(score: Score, stem: string, sampleRate = 44100): Float32Array {
  const out = new Float32Array(Math.round(score.duration_s * sampleRate));
  const want = (s: string) => stem === 'mix' || stem === s;
  if (want('vocals')) for (const n of score.melody) addTone(out, sampleRate, n.start_s, n.end_s, n.midi, 0.22, [1, 0.5, 0.25, 0.12]);
  if (want('other') || want('piano') || want('guitar')) {
    const amp = stem === 'mix' ? 0.05 : 0.08;
    for (const c of score.chords) for (const m of chordMidis(c.symbol)) addTone(out, sampleRate, c.start_s, c.end_s, m + 12, amp, [1, 0.3, 0.1]);
  }
  if (want('bass')) for (const c of score.chords) addTone(out, sampleRate, c.start_s, c.end_s, (chordMidis(c.symbol)[0] ?? 48) - 12, 0.18, [1, 0.4]);
  if (want('drums')) {
    for (const bar of score.bars) {
      bar.beats_s.forEach((b, i) => {
        const s0 = Math.round(b * sampleRate);
        const len = Math.round(0.12 * sampleRate);
        for (let k = 0; k < len && s0 + k < out.length; k++) {
          out[s0 + k] += (i === 0 ? 0.35 : 0.2) * Math.exp(-k / (0.025 * sampleRate)) * Math.sin((2 * Math.PI * 70 * k) / sampleRate);
        }
      });
    }
  }
  return out;
}
