/**
 * Audio engine contract (docs/spec.md §7.3).
 *
 * The engine OWNS THE CLOCK. Playhead, sheet cursor, chord chart and practice
 * scoring all read `engine.getTime()`. That returns the song position in
 * seconds, already compensated for playback speed and output latency.
 *
 * Owner: the audio-engine module (src/audio/*). Other modules use only this
 * interface, via `engine` from './engine', and the hooks in './hooks'.
 */

export type PlaybackSource = 'mix' | 'stems';

export interface StemMix {
  /** Linear gain 0..2 (1 = unity). */
  gain: number;
  muted: boolean;
  solo: boolean;
}

export interface LoopRange {
  start: number;
  end: number;
}

export interface MetronomeSettings {
  enabled: boolean;
  /** Linear 0..1. */
  volume: number;
  /** Bars of count-in before playback starts from a stopped state (0 = none). */
  countInBars: number;
}

export interface GuideSettings {
  enabled: boolean;
  /** Linear 0..1. */
  volume: number;
}

export interface EngineState {
  songId: string | null;
  /** True once at least the mix is decoded and playable. */
  loaded: boolean;
  loading: boolean;
  error: string | null;
  duration: number;
  playing: boolean;
  /** True while a count-in is sounding (playing is also true). */
  countingIn: boolean;
  source: PlaybackSource;
  /** Playback rate 0.5..1.5, pitch preserved. */
  speed: number;
  /** Semitones -12..12. */
  transpose: number;
  /**
   * Loop range (song seconds). While `loopEnabled`, playback that reaches
   * `loop.end` wraps to `loop.start`; play() from before the loop rolls into it
   * (pre-roll), play() from past it starts at `loop.start`, and a seek past it
   * plays on. With `loopEnabled` and no range the whole song loops.
   */
  loop: LoopRange | null;
  loopEnabled: boolean;
  /** Linear 0..2. */
  masterGain: number;
  /** Stems that are decoded and playable, in canonical order. */
  availableStems: string[];
  stems: Record<string, StemMix>;
  metronome: MetronomeSettings;
  guide: GuideSettings;
  /**
   * The "Mix" channel strip, used when `source` is 'mix' (set it with
   * `setStem('mix', …)`; its meter is `getStemMeter('mix')`). `solo` is ignored.
   */
  mixChannel: StemMix;
  /** Stems requested but not decoded yet (fetching or decoding), in canonical order. */
  pendingStems: string[];
  /**
   * True while the time-stretcher is being prepared for the current source
   * (the first speed/transpose change of a song takes a moment). Playback
   * continues unchanged until it is ready.
   */
  preparing: boolean;
}

export interface MeterReading {
  /** Linear peak per channel (0..1+), [left, right]. */
  peak: [number, number];
  /** Linear RMS per channel, [left, right]. */
  rms: [number, number];
}

export interface GuideNote {
  start_s: number;
  end_s: number;
  midi: number;
}

export interface AudioEngine {
  // ---- lifecycle -------------------------------------------------------
  /** Fetch and decode the mix (and the given stems) for a song. Resolves when the mix is playable. */
  load(songId: string, opts: { stems: string[]; duration?: number }): Promise<void>;
  /** Add stems that became available after load (e.g. separation finished). */
  addStems(stems: string[]): Promise<void>;
  unload(): void;

  // ---- transport -------------------------------------------------------
  play(): Promise<void>;
  pause(): void;
  /** Pause and return to the position where playback last started. */
  stop(): void;
  toggle(): Promise<void>;
  seek(seconds: number): void;
  /** Current song position in seconds (latency- and speed-compensated). */
  getTime(): number;
  /**
   * Song position being rendered right now: where `pause()` called now holds.
   * While playing it is ahead of `getTime()` by about the output latency × speed
   * (equal to it while stopped, and during the lead-in after play or a seek).
   * Optional for other implementations; callers fall back to
   * `getTime() + getOutputLatency() × speed`.
   */
  getRenderedTime?(): number;
  isPlaying(): boolean;

  // ---- playback settings --------------------------------------------------
  setSpeed(rate: number): void;
  setTranspose(semitones: number): void;
  setLoop(range: LoopRange | null): void;
  setLoopEnabled(on: boolean): void;
  setSource(source: PlaybackSource): void;
  /** Change a stem's channel strip; `stem` may also be 'mix' for the Mix strip. */
  setStem(stem: string, patch: Partial<StemMix>): void;
  setMasterGain(gain: number): void;
  /** Beat grid in song seconds, used by the metronome and count-in. */
  setBeatGrid(beats: number[], downbeats: number[]): void;
  /** Notes played by the guide tone (usually the melody), in song seconds. */
  setGuideNotes(notes: GuideNote[]): void;
  setMetronome(patch: Partial<MetronomeSettings>): void;
  setGuide(patch: Partial<GuideSettings>): void;

  // ---- metering ----------------------------------------------------------
  getMasterMeter(): MeterReading;
  /** Post-fader, pre-mute meter of a stem strip ('mix' = the Mix strip). */
  getStemMeter(stem: string): MeterReading;

  // ---- shared audio context ------------------------------------------------
  /** The engine's AudioContext. Practice mode records the microphone through it. */
  getContext(): AudioContext | null;
  /** Estimated output latency in seconds (baseLatency + outputLatency). */
  getOutputLatency(): number;

  // ---- state subscription ---------------------------------------------------
  getState(): EngineState;
  subscribe(listener: (state: EngineState) => void): () => void;
}

export const DEFAULT_ENGINE_STATE: EngineState = {
  songId: null,
  loaded: false,
  loading: false,
  error: null,
  duration: 0,
  playing: false,
  countingIn: false,
  source: 'mix',
  speed: 1,
  transpose: 0,
  loop: null,
  loopEnabled: false,
  masterGain: 1,
  availableStems: [],
  stems: {},
  metronome: { enabled: false, volume: 0.6, countInBars: 0 },
  guide: { enabled: false, volume: 0.35 },
  mixChannel: { gain: 1, muted: false, solo: false },
  pendingStems: [],
  preparing: false,
};

/** Speed limits (playback rate, pitch preserved). */
export const MIN_SPEED = 0.5;
export const MAX_SPEED = 1.5;
/** Transpose limits in semitones. */
export const MIN_TRANSPOSE = -12;
export const MAX_TRANSPOSE = 12;
/** Upper bound of channel and master gains (linear; 2 ≈ +6 dB). */
export const MAX_GAIN = 2;
