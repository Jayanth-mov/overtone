/**
 * Overtone data contract: TypeScript mirror of backend/overtone/schema.py.
 * Change both files (and docs/spec.md §4) together.
 *
 * Conventions: seconds are measured from the start of the song's audio.wav;
 * musical time is integer ticks at PPQ per quarter note from the start of bar 0;
 * pitches are MIDI note numbers (60 = middle C).
 */

export const PPQ = 480;
export const SCORE_VERSION = 1;

export const CANONICAL_STEMS = ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other'] as const;
export type StemName = (typeof CANONICAL_STEMS)[number];

export const STAGE_ORDER = ['ingest', 'rhythm', 'separate', 'harmony', 'melody', 'lyrics', 'notes', 'score'] as const;
export type StageName = (typeof STAGE_ORDER)[number];
export type StageStatus = 'pending' | 'running' | 'done' | 'error' | 'skipped';
export type SongStatus = 'queued' | 'processing' | 'ready' | 'error';
export type Mode = 'major' | 'minor';
export type Quality = 'fast' | 'best';

// --------------------------------------------------------------------------- //
// Song record
// --------------------------------------------------------------------------- //

export interface StageState {
  status: StageStatus;
  progress: number; // 0..1
  message: string | null;
  started_at: string | null;
  finished_at: string | null;
  error: string | null;
  model: string | null;
}

export interface KeyOverride {
  tonic: string;
  mode: Mode;
}

export interface ChordEdit {
  tick: number;
  symbol: string;
}

export interface LyricEdit {
  note_tick: number;
  text: string;
}

export interface ScoreOverrides {
  tempo_multiplier: 0.5 | 1 | 2;
  downbeat_shift: number;
  beats_per_bar: number | null;
  key: KeyOverride | null;
  chord_edits: ChordEdit[];
  lyric_edits: LyricEdit[];
}

export interface SongOptions {
  quality: Quality;
  language: string | null;
}

export interface Song {
  id: string;
  title: string;
  artist: string | null;
  filename: string;
  created_at: string;
  duration_s: number;
  sample_rate: number;
  channels: number;
  size_bytes: number;
  status: SongStatus;
  stages: Record<StageName, StageState>;
  stems: string[];
  has_score: boolean;
  options: SongOptions;
  overrides: ScoreOverrides;
}

// --------------------------------------------------------------------------- //
// Tool outputs (analysis/*.json)
// --------------------------------------------------------------------------- //

export interface ToolInfo {
  name: string;
  version: string;
  model: string;
  device: string;
  elapsed_s: number;
}

export interface BeatsFile {
  tool: ToolInfo;
  beats: number[];
  downbeats: number[];
}

export interface SectionSpan {
  start: number;
  end: number;
  label: string;
}

export interface SectionsFile {
  tool: ToolInfo;
  sections: SectionSpan[];
}

export interface ChordSpan {
  start: number;
  end: number;
  label: string; // Harte syntax: "C:maj", "A:min7", "G:7/3", "N"
  confidence: number;
}

export interface ChordsFile {
  tool: ToolInfo;
  chords: ChordSpan[];
}

export interface KeyCandidate {
  tonic: string;
  mode: Mode;
  score: number;
}

export interface KeyFile {
  tool: ToolInfo;
  tonic: string;
  mode: Mode;
  confidence: number;
  alternatives: KeyCandidate[];
}

export interface F0Track {
  hop_s: number;
  t0_s: number;
  hz: number[]; // 0 where unvoiced
  confidence: number[];
}

export interface RawMelodyNote {
  start: number;
  end: number;
  midi: number;
  pitch: number; // fractional MIDI
  confidence: number;
}

export interface MelodyFile {
  tool: ToolInfo;
  f0: F0Track;
  notes: RawMelodyNote[];
}

export interface LyricWordSpan {
  start: number;
  end: number;
  text: string;
  confidence: number;
}

export interface LyricSegment {
  start: number;
  end: number;
  text: string;
  words: LyricWordSpan[];
}

export interface LyricsFile {
  tool: ToolInfo;
  language: string;
  segments: LyricSegment[];
}

export interface RawNote {
  start: number;
  end: number;
  midi: number;
  velocity: number;
}

export interface PedalSpan {
  start: number;
  end: number;
}

export interface NotesFile {
  tool: ToolInfo;
  part: string;
  notes: RawNote[];
  pedal: PedalSpan[];
}

export interface SeparationFile {
  tool: ToolInfo;
  stems: Record<string, string>;
  sample_rate: number;
  num_samples: number;
}

// --------------------------------------------------------------------------- //
// The smart lead sheet (score.json)
// --------------------------------------------------------------------------- //

export interface TimeSignature {
  numerator: number;
  denominator: number;
}

export interface ScoreKey {
  tonic: string;
  mode: Mode;
  fifths: number; // -7..7
  confidence: number;
}

export interface Bar {
  index: number;
  tick: number;
  ticks: number;
  start_s: number;
  end_s: number;
  beats_s: number[];
  pickup: boolean;
}

export interface Section {
  label: string;
  start_bar: number;
  end_bar: number; // exclusive
  start_s: number;
  end_s: number;
}

export interface ChordEvent {
  tick: number;
  dur: number;
  start_s: number;
  end_s: number;
  symbol: string; // "Am7", "G/B", "N.C."
  root: string | null;
  quality: string;
  bass: string | null;
  simple: string;
  confidence: number;
}

export interface MelodyNote {
  tick: number;
  dur: number;
  midi: number;
  start_s: number;
  end_s: number;
  cents: number;
  lyric: string | null; // trailing "-" = word continues; "_" = held syllable
  confidence: number;
}

export interface LyricWord {
  text: string;
  start_s: number;
  end_s: number;
  tick: number;
  confidence: number;
}

export interface LyricLine {
  start_s: number;
  end_s: number;
  text: string;
  words: LyricWord[];
}

export interface PartNote {
  tick: number;
  dur: number;
  midi: number;
  velocity: number;
  start_s: number;
  end_s: number;
}

export interface Score {
  version: 1;
  song_id: string;
  title: string;
  duration_s: number;
  ppq: 480;
  time_signature: TimeSignature;
  tempo_bpm: number;
  key: ScoreKey;
  bars: Bar[];
  sections: Section[];
  chords: ChordEvent[];
  melody: MelodyNote[];
  lyrics: LyricLine[];
  parts: Record<string, PartNote[]>;
  sources: Record<string, string>;
  warnings: string[];
}

// --------------------------------------------------------------------------- //
// API payloads
// --------------------------------------------------------------------------- //

export interface PeaksResponse {
  sample_rate: number;
  samples_per_bin: number;
  channels: number;
  length: number; // number of bins
  data: string; // base64 of int8 [min, max] pairs: bin-major, channel-minor
}

export interface SpectrogramMeta {
  px_per_second: number;
  tile_width: number;
  height: number;
  f_min: number;
  f_max: number;
  scale: 'log' | 'mel' | 'linear';
  tiles: number;
}

export interface ProcessRequest {
  stages?: StageName[] | null;
  force?: boolean;
}

export interface SongPatch {
  title?: string | null;
  artist?: string | null;
  options?: SongOptions | null;
  /** Only the fields sent change: the backend merges them into the stored overrides and rebuilds the score. */
  overrides?: Partial<ScoreOverrides> | null;
}

export interface StageEvent {
  type: 'stage';
  song_id: string;
  stage: StageName;
  state: StageState;
}

export interface SongEvent {
  type: 'song';
  song: Song;
}

export interface SongDeletedEvent {
  type: 'deleted';
  song_id: string;
}

export type ServerEvent = StageEvent | SongEvent | SongDeletedEvent;

export interface SystemInfo {
  version: string;
  disk_free_bytes: number;
  disk_total_bytes: number;
  data_dir: string;
  models_dir: string;
  tools: Record<string, { available: boolean; detail: string | null }>;
  models: Record<string, { present: boolean; path: string | null; size_bytes: number | null }>;
}

export const DEFAULT_OVERRIDES: ScoreOverrides = {
  tempo_multiplier: 1,
  downbeat_shift: 0,
  beats_per_bar: null,
  key: null,
  chord_edits: [],
  lyric_edits: [],
};
