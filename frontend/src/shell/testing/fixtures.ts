/**
 * Fake songs and scores for unit tests, Playwright mocks and visual checks.
 * Not imported by app code (so it never ships in the bundle).
 */
import {
  DEFAULT_OVERRIDES,
  PPQ,
  STAGE_ORDER,
  type Bar,
  type ChordEvent,
  type LyricLine,
  type MelodyNote,
  type Score,
  type Section,
  type Song,
  type StageName,
  type StageState,
  type SystemInfo,
} from '../../score/types';

export function stage(partial: Partial<StageState> = {}): StageState {
  return {
    status: 'pending',
    progress: 0,
    message: null,
    started_at: null,
    finished_at: null,
    error: null,
    model: null,
    ...partial,
  };
}

const MODELS: Partial<Record<StageName, string>> = {
  ingest: 'ffmpeg 7.1',
  rhythm: 'Beat This! (final0)',
  separate: 'BS-RoFormer SW 6-stem',
  harmony: 'BTC large-vocab',
  melody: 'SwiftF0 + segmenter',
  lyrics: 'whisper-large-v3-turbo (MLX)',
  notes: 'Transkun v2 / Basic Pitch',
  score: 'overtone score builder 0.1',
};

const ELAPSED: Record<StageName, number> = {
  ingest: 2.1,
  rhythm: 6.4,
  separate: 187.3,
  harmony: 9.8,
  melody: 4.2,
  lyrics: 31.7,
  notes: 52.9,
  score: 0.8,
};

/** All stages done, with plausible timings ending at `finishedAt`. */
export function doneStages(finishedAt = '2026-11-12T14:05:00Z'): Record<StageName, StageState> {
  let t = Date.parse(finishedAt) - STAGE_ORDER.reduce((a, s) => a + ELAPSED[s] * 1000, 0);
  const out = {} as Record<StageName, StageState>;
  for (const s of STAGE_ORDER) {
    const start = new Date(t).toISOString();
    t += ELAPSED[s] * 1000;
    out[s] = stage({
      status: 'done',
      progress: 1,
      message: null,
      started_at: start,
      finished_at: new Date(t).toISOString(),
      model: MODELS[s] ?? null,
    });
  }
  return out;
}

/** Stages for a song that is midway: earlier stages done, `running` at `progress`, later pending. */
export function processingStages(running: StageName, progress: number, message: string | null = null): Record<StageName, StageState> {
  const now = Date.now();
  const done = doneStages(new Date(now - 60_000).toISOString());
  const out = {} as Record<StageName, StageState>;
  let reached = false;
  for (const s of STAGE_ORDER) {
    if (s === running) {
      reached = true;
      out[s] = stage({
        status: 'running',
        progress,
        message,
        started_at: new Date(now - 42_000).toISOString(),
        model: MODELS[s] ?? null,
      });
    } else out[s] = reached ? stage() : done[s];
  }
  return out;
}

export function makeSong(partial: Partial<Song> & { id: string }): Song {
  return {
    title: partial.id,
    artist: null,
    filename: `${partial.id}.mp3`,
    created_at: '2026-11-12T14:00:00Z',
    duration_s: 214.62,
    sample_rate: 44100,
    channels: 2,
    size_bytes: 8_412_337,
    status: 'ready',
    stages: doneStages(),
    stems: ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other'],
    has_score: true,
    options: { quality: 'best', language: null },
    overrides: { ...DEFAULT_OVERRIDES },
    ...partial,
  };
}

const PROGRESSION: { symbol: string; root: string; quality: string; simple: string }[] = [
  { symbol: 'C', root: 'C', quality: 'maj', simple: 'C' },
  { symbol: 'G/B', root: 'G', quality: 'maj', simple: 'G' },
  { symbol: 'Am7', root: 'A', quality: 'min7', simple: 'Am' },
  { symbol: 'Fmaj7', root: 'F', quality: 'maj7', simple: 'F' },
];

const SECTION_PLAN: [string, number][] = [
  ['Intro', 4],
  ['Verse 1', 8],
  ['Chorus', 8],
  ['Verse 2', 8],
  ['Chorus', 8],
  ['Bridge', 4],
  ['Chorus', 8],
];

const LYRIC_WORDS = 'Hold the line when the night is long and the morning feels so far away'.split(' ');

/** A complete, self-consistent fake score (constant tempo, 4/4 by default). */
export function makeScore(opts: {
  songId: string;
  title?: string;
  bpm?: number;
  numerator?: number;
  offset_s?: number;
  pickup?: boolean;
}): Score {
  const bpm = opts.bpm ?? 96;
  const numerator = opts.numerator ?? 4;
  const beat = 60 / bpm;
  const offset = opts.offset_s ?? 0.35;
  const totalBars = SECTION_PLAN.reduce((a, [, n]) => a + n, 0);
  const bars: Bar[] = [];
  let tick = 0;
  let t = offset;
  for (let i = 0; i < totalBars; i++) {
    const beats = opts.pickup && i === 0 ? 1 : numerator;
    const beats_s = Array.from({ length: beats }, (_, b) => +(t + b * beat).toFixed(4));
    bars.push({
      index: i,
      tick,
      ticks: beats * PPQ,
      start_s: +t.toFixed(4),
      end_s: +(t + beats * beat).toFixed(4),
      beats_s,
      pickup: !!opts.pickup && i === 0,
    });
    tick += beats * PPQ;
    t += beats * beat;
  }
  const duration = t + 2.4;

  const sections: Section[] = [];
  let barCursor = 0;
  for (const [label, n] of SECTION_PLAN) {
    const start = barCursor;
    const end = Math.min(totalBars, barCursor + n);
    sections.push({ label, start_bar: start, end_bar: end, start_s: bars[start].start_s, end_s: bars[end - 1].end_s });
    barCursor = end;
  }

  const chords: ChordEvent[] = [];
  bars.forEach((bar, i) => {
    const c = PROGRESSION[i % PROGRESSION.length];
    chords.push({
      tick: bar.tick,
      dur: bar.ticks,
      start_s: bar.start_s,
      end_s: bar.end_s,
      symbol: c.symbol,
      root: c.root,
      quality: c.quality,
      bass: c.symbol.includes('/') ? c.symbol.split('/')[1] : null,
      simple: c.simple,
      confidence: 0.55 + ((i * 37) % 40) / 100,
    });
  });

  const melody: MelodyNote[] = [];
  const lyrics: LyricLine[] = [];
  const scale = [60, 62, 64, 65, 67, 69, 71, 72];
  for (let i = 4; i < totalBars; i += 2) {
    const words: LyricLine['words'] = [];
    for (let b = 0; b < numerator; b++) {
      const bar = bars[i];
      const start_s = bar.beats_s[b] ?? bar.start_s;
      const noteTick = bar.tick + b * PPQ;
      const word = LYRIC_WORDS[(i + b) % LYRIC_WORDS.length];
      melody.push({
        tick: noteTick,
        dur: PPQ,
        midi: scale[(i + b * 3) % scale.length],
        start_s,
        end_s: start_s + beat * 0.9,
        cents: ((i * 7 + b * 13) % 30) - 15,
        lyric: word,
        confidence: 0.8,
      });
      words.push({ text: word, start_s, end_s: start_s + beat * 0.9, tick: noteTick, confidence: 0.86 });
    }
    lyrics.push({
      start_s: words[0].start_s,
      end_s: words[words.length - 1].end_s,
      text: words.map((w) => w.text).join(' '),
      words,
    });
  }

  return {
    version: 1,
    song_id: opts.songId,
    title: opts.title ?? opts.songId,
    duration_s: +duration.toFixed(3),
    ppq: 480,
    time_signature: { numerator, denominator: 4 },
    tempo_bpm: bpm,
    key: { tonic: 'C', mode: 'major', fifths: 0, confidence: 0.82 },
    bars,
    sections,
    chords,
    melody,
    lyrics,
    parts: {},
    sources: {
      rhythm: 'Beat This! (final0)',
      separate: 'BS-RoFormer SW 6-stem',
      harmony: 'BTC large-vocab',
      key: 'chroma + chord evidence',
      melody: 'SwiftF0 + segmenter',
      lyrics: 'whisper-large-v3-turbo (MLX)',
      notes: 'Transkun v2 / Basic Pitch',
    },
    warnings: [
      'Downbeat confidence is low in bars 1–4 (intro); check "Shift downbeat" if bar 1 looks wrong.',
      'Lyrics confidence is low in the Bridge (bars 37–40).',
    ],
  };
}

export function makeSystemInfo(partial: Partial<SystemInfo> = {}): SystemInfo {
  return {
    version: '0.1.0',
    disk_free_bytes: 412_380_000_000,
    disk_total_bytes: 1_000_000_000_000,
    data_dir: '/Volumes/SSD/Overtone/data',
    models_dir: '/Volumes/SSD/Overtone/models',
    tools: {
      separate: { available: true, detail: null },
      rhythm: { available: true, detail: null },
      harmony: { available: true, detail: null },
      vocals: { available: true, detail: null },
      notes: { available: false, detail: 'models not downloaded' },
    },
    models: {},
    ...partial,
  };
}

/** A small library covering every state the UI must handle. */
export function demoLibrary(): { songs: Song[]; scores: Record<string, Score> } {
  const ready = makeSong({
    id: 'golden-hour-3f2a',
    title: 'Golden Hour',
    artist: 'Mara Lind',
    filename: 'Golden Hour (master).wav',
    created_at: '2026-11-12T13:58:00Z',
    duration_s: 128.79,
    size_bytes: 22_715_904,
  });
  const ready2 = makeSong({
    id: 'paper-boats-91c0',
    title: 'Paper Boats',
    artist: 'The Lanterns',
    filename: 'paper_boats.flac',
    created_at: '2026-11-11T09:12:00Z',
    duration_s: 201.35,
    channels: 2,
    size_bytes: 31_288_402,
    options: { quality: 'fast', language: 'en' },
    stems: ['vocals', 'drums', 'bass', 'other'],
  });
  const processing = makeSong({
    id: 'night-drive-a771',
    title: 'Night Drive',
    artist: null,
    filename: 'night drive demo.m4a',
    created_at: '2026-11-12T14:20:00Z',
    duration_s: 187.4,
    size_bytes: 6_011_233,
    status: 'processing',
    stages: processingStages('separate', 0.42, 'Separating (chunk 12/28)'),
    stems: [],
    has_score: true,
  });
  const failed = makeSong({
    id: 'voice-memo-12-0d4e',
    title: 'Voice Memo 12',
    filename: 'Voice Memo 12.m4a',
    created_at: '2026-11-10T19:41:00Z',
    duration_s: 48.2,
    channels: 1,
    size_bytes: 784_220,
    status: 'error',
    stages: {
      ...doneStages('2026-11-10T19:45:00Z'),
      lyrics: stage({
        status: 'error',
        progress: 0.3,
        started_at: '2026-11-10T19:44:10Z',
        finished_at: '2026-11-10T19:44:31Z',
        error: 'Whisper produced no words (no singing detected).',
        model: MODELS.lyrics ?? null,
      }),
      notes: stage({ status: 'skipped', progress: 1 }),
    },
  });
  return {
    songs: [ready, ready2, processing, failed],
    scores: {
      [ready.id]: makeScore({ songId: ready.id, title: ready.title, bpm: 96 }),
      [ready2.id]: makeScore({ songId: ready2.id, title: ready2.title, bpm: 122, numerator: 3 }),
      [processing.id]: makeScore({ songId: processing.id, title: processing.title, bpm: 110 }),
      [failed.id]: makeScore({ songId: failed.id, title: failed.title, bpm: 80 }),
    },
  };
}
