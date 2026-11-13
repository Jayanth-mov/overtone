/**
 * An in-memory AudioEngine for component tests (no Web Audio). It applies the
 * same state rules as the real engine (clamping, stems, mix channel) and
 * records every call, so tests can assert on what a panel asked for:
 *
 *   const { fake } = vi.hoisted(() => ({ fake: { engine: null as FakeEngine | null } }));
 *   vi.mock('../../audio/engine', async () => {
 *     const m = await import('../../audio/testing/fakeEngine');
 *     fake.engine = m.createFakeEngine();
 *     return { engine: fake.engine, createEngine: m.createFakeEngine };
 *   });
 */
import { clampGain } from '../mixing';
import {
  DEFAULT_ENGINE_STATE,
  MAX_GAIN,
  MAX_SPEED,
  MAX_TRANSPOSE,
  MIN_SPEED,
  MIN_TRANSPOSE,
  type AudioEngine,
  type EngineState,
  type MeterReading,
  type StemMix,
} from '../types';

export interface FakeEngine extends AudioEngine {
  /** Every call as [method, args]. */
  readonly calls: Array<[string, unknown[]]>;
  /** Calls to one method (arguments only). */
  callsTo(method: string): unknown[][];
  /** Replace parts of the state (and notify subscribers), e.g. to simulate a loaded song. */
  setState(patch: Partial<EngineState>): void;
  /** Song position returned by getTime(). */
  time: number;
  /** Reading returned by the meters. */
  meter: MeterReading;
}

export function createFakeEngine(initial: Partial<EngineState> = {}): FakeEngine {
  let state: EngineState = { ...DEFAULT_ENGINE_STATE, ...initial };
  const listeners = new Set<(s: EngineState) => void>();
  const calls: Array<[string, unknown[]]> = [];
  const set = (patch: Partial<EngineState>) => {
    state = { ...state, ...patch };
    for (const l of Array.from(listeners)) l(state);
  };
  const rec = (name: string, args: unknown[]) => calls.push([name, args]);
  const stemDefault: StemMix = { gain: 1, muted: false, solo: false };

  const e: FakeEngine = {
    calls,
    callsTo: (m) => calls.filter(([n]) => n === m).map(([, a]) => a),
    setState: set,
    time: 0,
    meter: { peak: [0, 0], rms: [0, 0] },

    async load(songId, opts) {
      rec('load', [songId, opts]);
      set({
        ...DEFAULT_ENGINE_STATE,
        songId,
        loaded: true,
        duration: opts.duration ?? 0,
        availableStems: [...opts.stems],
        stems: Object.fromEntries(opts.stems.map((s) => [s, { ...stemDefault }])),
        metronome: state.metronome,
        guide: state.guide,
        masterGain: state.masterGain,
      });
    },
    async addStems(stems) {
      rec('addStems', [stems]);
      set({
        availableStems: Array.from(new Set([...state.availableStems, ...stems])),
        stems: { ...Object.fromEntries(stems.map((s) => [s, { ...stemDefault }])), ...state.stems },
      });
    },
    unload() {
      rec('unload', []);
      set({ ...DEFAULT_ENGINE_STATE, metronome: state.metronome, guide: state.guide, masterGain: state.masterGain });
    },
    async play() {
      rec('play', []);
      if (state.loaded) set({ playing: true });
    },
    pause() {
      rec('pause', []);
      set({ playing: false, countingIn: false });
    },
    stop() {
      rec('stop', []);
      set({ playing: false, countingIn: false });
    },
    async toggle() {
      rec('toggle', []);
      if (state.playing) set({ playing: false });
      else if (state.loaded) set({ playing: true });
    },
    seek(seconds) {
      rec('seek', [seconds]);
      e.time = Math.max(0, seconds);
    },
    getTime: () => e.time,
    // Like the real engine: ahead of the heard position by the output latency while playing.
    getRenderedTime: () => (state.playing ? e.time + (e.getOutputLatency() + 0.005) * state.speed : e.time),
    isPlaying: () => state.playing,
    setSpeed(rate) {
      rec('setSpeed', [rate]);
      set({ speed: Math.round(Math.min(MAX_SPEED, Math.max(MIN_SPEED, rate)) * 1000) / 1000 });
    },
    setTranspose(semitones) {
      rec('setTranspose', [semitones]);
      set({ transpose: Math.round(Math.min(MAX_TRANSPOSE, Math.max(MIN_TRANSPOSE, semitones))) });
    },
    setLoop(range) {
      rec('setLoop', [range]);
      set({ loop: range ? { start: Math.min(range.start, range.end), end: Math.max(range.start, range.end) } : null });
    },
    setLoopEnabled(on) {
      rec('setLoopEnabled', [on]);
      set({ loopEnabled: on });
    },
    setSource(source) {
      rec('setSource', [source]);
      set({ source });
    },
    setStem(stem, patch) {
      rec('setStem', [stem, patch]);
      const p = { ...patch, ...(patch.gain !== undefined ? { gain: clampGain(patch.gain) } : {}) };
      if (stem === 'mix') set({ mixChannel: { ...state.mixChannel, ...p } });
      else set({ stems: { ...state.stems, [stem]: { ...(state.stems[stem] ?? stemDefault), ...p } } });
    },
    setMasterGain(gain) {
      rec('setMasterGain', [gain]);
      set({ masterGain: Math.min(MAX_GAIN, Math.max(0, gain)) });
    },
    setBeatGrid(beats, downbeats) {
      rec('setBeatGrid', [beats, downbeats]);
    },
    setGuideNotes(notes) {
      rec('setGuideNotes', [notes]);
    },
    setMetronome(patch) {
      rec('setMetronome', [patch]);
      set({ metronome: { ...state.metronome, ...patch } });
    },
    setGuide(patch) {
      rec('setGuide', [patch]);
      set({ guide: { ...state.guide, ...patch } });
    },
    getMasterMeter: () => e.meter,
    getStemMeter: () => e.meter,
    getContext: () => null,
    getOutputLatency: () => 0,
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return e;
}
