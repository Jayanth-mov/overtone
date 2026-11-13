/**
 * The practice session: one app-wide controller that owns the microphone and
 * MIDI inputs, maps their timestamps to song time, feeds the scorers, drives
 * the engine (lowering the player's stem, wait mode, section loops) and
 * publishes low-rate status to `usePractice`.
 *
 * It is independent of the Practice panel's React lifecycle, so a take keeps
 * running while the player looks at the Sheet.
 */
import { engine } from '../audio/engine';
import { subscribeFrame } from '../audio/hooks';
import type { PlaybackSource } from '../audio/types';
import { arrange, type Arrangement } from '../score/interpret';
import type { Score } from '../score/types';
import { useInterpretation } from '../state/interpretation';
import { selectSelectedScore, useLibrary } from '../state/library';
import { EMPTY_LIVE, TRIM_LIMIT_MS, usePractice, type LiveStats } from '../state/practice';
import { notify } from '../shell/notify';
import { runCalibration } from './audio/calibration';
import { defaultOutputLabel, describeMicError, listMicDevices, looksLikeHeadphones, MicInput, micPermission } from './audio/mic';
import { PitchTracker } from './audio/pitchTracker';
import { SongClock } from './clock';
import { DEFAULT_INPUT_LATENCY_MS, micShiftSec, midiShiftSec, type LatencyInputs } from './latency';
import { MidiInput, type MidiNoteEvent } from './midi';
import { foldedCentsOff, hzToMidi, midiName } from './music';
import { checkChord, spectrumToChroma } from './scoring/chroma';
import { GuitarScorer, type ChordTarget } from './scoring/guitar';
import { onsetGroups, PianoMatcher, type PianoTarget, type PlayedKind } from './scoring/piano';
import { computeResults, type JudgedItem, type PracticeResults } from './scoring/results';
import { SingScorer, TOLERANCE_CENTS, type SingTarget } from './scoring/sing';
import { getBest, getCalibration, recordBest, setCalibration, type CalibrationRecord } from './storage';
import {
  arrangementSettings,
  buildChordTargets,
  buildPianoTargets,
  buildSingTargets,
  MODE_INSTRUMENT,
  MODE_STEM,
  modeForInstrument,
  sectionSpans,
  type PracticeMode,
  type SectionSpan,
} from './targets';

/** Recent pitch frames for drawing the live trace. */
export class TraceBuffer {
  readonly song: Float64Array;
  readonly midi: Float32Array;
  /** 1 = within tolerance of the target sounding then, 0 = not (or no target). */
  readonly ok: Uint8Array;
  head = 0;
  count = 0;
  constructor(readonly capacity = 2400) {
    this.song = new Float64Array(capacity);
    this.midi = new Float32Array(capacity);
    this.ok = new Uint8Array(capacity);
  }
  push(song: number, midi: number, ok: boolean): void {
    this.song[this.head] = song;
    this.midi[this.head] = midi;
    this.ok[this.head] = ok ? 1 : 0;
    this.head = (this.head + 1) % this.capacity;
    this.count = Math.min(this.capacity, this.count + 1);
  }
  clear(): void {
    this.head = 0;
    this.count = 0;
  }
  /** Visit points oldest → newest. */
  forEach(cb: (song: number, midi: number, ok: boolean) => void): void {
    const start = (this.head - this.count + this.capacity) % this.capacity;
    for (let k = 0; k < this.count; k++) {
      const i = (start + k) % this.capacity;
      cb(this.song[i], this.midi[i], this.ok[i] === 1);
    }
  }
  lastSong(): number {
    if (this.count === 0) return Number.NaN;
    return this.song[(this.head - 1 + this.capacity) % this.capacity];
  }
}

export interface LivePitch {
  hz: number;
  midi: number;
  /** Folded cents from the target sounding at that moment (or from the nearest semitone). */
  cents: number;
  /** MIDI note the cents refer to. */
  reference: number;
  hasTarget: boolean;
  levelDb: number;
  /** performance.now() of the reading. */
  at: number;
}

export interface KeyFlash {
  midi: number;
  kind: PlayedKind;
  at: number;
}

interface RestoreState {
  source: PlaybackSource | null;
  stem: string | null;
  stemGain: number | null;
  duckedGain: number | null;
  countInBars: number | null;
}

const VIEW_RELEASE_MS = 3000;
const CHROMA_INTERVAL_MS = 40;
/**
 * Piano targets are marked missed only this long (real seconds) after their
 * window closed: a key press is dispatched to the page a little after it
 * happened (behind a frame, a busy main thread), and one that was inside the
 * window must still find its note pending.
 */
export const MIDI_SETTLE_SEC = 0.05;
/** Wait mode stops the sound this long (real seconds) before a chord's onset. */
const WAIT_STOP_EARLY_SEC = 0.01;

/**
 * Song position being rendered now (where engine.pause() holds): ahead of
 * engine.getTime(), the heard position, by about the output latency.
 */
function renderedTime(speed: number): number {
  return engine.getRenderedTime?.() ?? engine.getTime() + (engine.getOutputLatency() + 0.005) * speed;
}

export class PracticeSession {
  readonly mic = new MicInput();
  readonly midi = new MidiInput();
  readonly clock: SongClock;

  // ---- targets (rebuilt when the score, interpretation or hand changes) ----
  mode: PracticeMode | null = null;
  score: Score | null = null;
  arrangement: Arrangement | null = null;
  arrangeError: string | null = null;
  sections: SectionSpan[] = [];
  singTargets: SingTarget[] = [];
  pianoTargets: PianoTarget[] = [];
  chordTargets: ChordTarget[] = [];
  /** Capo actually used by the guitar arrangement. */
  capo = 0;

  // ---- scorers (always present when targets exist; reset at start) ----
  singScorer: SingScorer | null = null;
  pianoMatcher: PianoMatcher | null = null;
  guitarScorer: GuitarScorer | null = null;

  // ---- live display data ----
  readonly trace = new TraceBuffer();
  livePitch: LivePitch | null = null;
  readonly chroma = new Float64Array(12);
  chromaLevelDb = -Infinity;
  chromaAt = 0;
  /** Guitar: input level (dBFS, in the midi slot) per chroma frame; ok = the frame matched the chord. */
  readonly strumTrace = new TraceBuffer(1200);
  /** Keys currently held: midi → velocity. */
  readonly pressed = new Map<number, number>();
  flashes: KeyFlash[] = [];
  /** Indices (into pianoTargets) of the chord wait mode is holding for. */
  waitingGroup: number[] | null = null;

  private running = false;
  private initialized = false;
  private tracker: PitchTracker | null = null;
  private fallbackCtx: AudioContext | null = null;
  private targetsKey = '';
  private restore: RestoreState | null = null;
  private takeStartedAt = 0;
  private frameUnsub: (() => void) | null = null;
  private chromaTimer: ReturnType<typeof setInterval> | null = null;
  private freqBuf: Float32Array<ArrayBuffer> | null = null;
  private timeBuf: Float32Array<ArrayBuffer> | null = null;
  private lastChromaCtx = -1;
  private liveTimer: ReturnType<typeof setTimeout> | null = null;
  private streak = 0;
  private bestStreak = 0;
  /**
   * Last position heard while playing (piano jump detection). It is kept while
   * paused, so a seek made during a pause is seen as a jump on resume.
   */
  private prevHeard: { song: number; perf: number; paused: boolean } | null = null;
  private groups: number[][] = [];
  private groupPtr = 0;
  private views = 0;
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;
  private calibrationAbort: AbortController | null = null;
  private lastEngineSong: string | null = null;
  private lastEngineCtx: AudioContext | null = null;
  /** The loop range the running take is limited to (null = the whole song). */
  private takeRange: { start: number; end: number } | null = null;
  private opening: Promise<boolean> | null = null;
  private version = 0;
  private changeListeners = new Set<() => void>();

  constructor() {
    this.clock = new SongClock({
      perfNow: () => performance.now(),
      contextTime: () => this.mic.context?.currentTime ?? null,
      songTime: () => engine.getTime(),
      isPlaying: () => engine.isPlaying() && !engine.getState().countingIn,
      speed: () => engine.getState().speed,
    });
  }

  /** Subscribe to target/scorer rebuilds (for React views; see usePracticeSession). */
  readonly subscribe = (cb: () => void): (() => void) => {
    this.changeListeners.add(cb);
    return () => this.changeListeners.delete(cb);
  };

  readonly getVersion = (): number => this.version;

  private bump(): void {
    this.version++;
    for (const cb of this.changeListeners) cb();
  }

  // ======================================================================
  // Setup
  // ======================================================================

  /** Subscribe to the stores and inputs (idempotent). */
  init(): void {
    if (this.initialized) return;
    this.initialized = true;

    useLibrary.subscribe((s, prev) => {
      if (s.selectedId !== prev.selectedId || s.scores !== prev.scores) this.rebuildTargets();
    });
    useInterpretation.subscribe(() => this.rebuildTargets());
    usePractice.subscribe((s, prev) => {
      if (s.hand !== prev.hand) this.rebuildTargets();
      if (s.tolerance !== prev.tolerance) this.singScorer?.setTolerance(TOLERANCE_CENTS[s.tolerance]);
      if (s.partLevel !== prev.partLevel && this.running) this.applyDuck();
      if (s.midiInputId !== prev.midiInputId) this.midi.select(s.midiInputId);
      if (s.micDeviceId !== prev.micDeviceId) this.loadCalibrationRecord();
      if (s.waitMode !== prev.waitMode && this.running) this.syncCountIn();
    });
    engine.subscribe((st) => {
      if (st.songId !== this.lastEngineSong) {
        if (this.running) this.stop('song-changed');
        this.lastEngineSong = st.songId;
        this.refreshBest();
      }
      if (this.running) this.ensureDuck();
      if (this.running && this.takeRange) {
        // The loop the take was limited to was switched off or replaced: judge the rest of the song again.
        const r = this.takeRange;
        const same = st.loopEnabled && !!st.loop && Math.abs(st.loop.start - r.start) < 1e-3 && Math.abs(st.loop.end - r.end) < 1e-3;
        if (!same) this.liftRestriction();
      }
      this.checkContext();
      this.updateNotice();
    });

    this.mic.onState(() => this.syncMic());
    this.mic.onBlock((samples, frame) => this.handleMicBlock(samples, frame));
    this.midi.onState(() => this.syncMidi());
    this.midi.onNote((e) => this.handleMidi(e));
    this.midi.select(usePractice.getState().midiInputId);
    navigator.mediaDevices?.addEventListener?.('devicechange', () => void this.refreshDevices());

    this.lastEngineSong = engine.getState().songId;
    this.syncMidi();
    this.loadCalibrationRecord();
    this.rebuildTargets();
    void micPermission().then((permission) => {
      usePractice.setState((s) => ({ mic: { ...s.mic, permission } }));
      if (permission === 'granted') {
        void this.refreshDevices();
        this.maybeAutoOpenMic();
      }
    });
    exposeDebugHook(this);
  }

  /** A Practice panel mounted. Returns the matching detach function. */
  attachView(): () => void {
    this.init();
    this.views++;
    if (this.releaseTimer) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }
    this.maybeAutoOpenMic();
    if (this.mode === 'piano') void this.midi.request();
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      this.views--;
      if (this.views <= 0 && !this.running) {
        this.releaseTimer = setTimeout(() => {
          this.releaseTimer = null;
          if (this.views <= 0 && !this.running && !this.calibrationAbort) this.releaseInputs();
        }, VIEW_RELEASE_MS);
      }
    };
  }

  /**
   * With microphone permission already granted and a panel on screen, open the
   * mic right away so the level meter works before the first take.
   */
  private maybeAutoOpenMic(): void {
    const st = usePractice.getState();
    if (this.views > 0 && this.mode && this.mode !== 'piano' && st.mic.permission === 'granted' && this.mic.status === 'closed') {
      void this.ensureMic(false);
    }
  }

  get isRunning(): boolean {
    return this.running;
  }

  setMode(mode: PracticeMode): void {
    if (this.running) this.stop('mode-changed');
    useInterpretation.getState().set({ instrument: MODE_INSTRUMENT[mode] });
    if (mode === 'piano') void this.midi.request();
    else this.maybeAutoOpenMic();
  }

  /** Switch microphone. */
  async selectMic(deviceId: string | null): Promise<void> {
    usePractice.getState().setSettings({ micDeviceId: deviceId });
    if (this.mic.status === 'open' || this.mic.status === 'opening') {
      await this.openMic(deviceId, true);
    }
  }

  /** Open the microphone (user gesture: also resumes a suspended context). */
  async enableMic(): Promise<boolean> {
    return this.ensureMic(true);
  }

  async refreshDevices(): Promise<void> {
    try {
      const [devices, outLabel] = await Promise.all([listMicDevices(), defaultOutputLabel()]);
      usePractice.setState((s) => ({
        mic: { ...s.mic, devices },
        output: { label: outLabel, headphones: looksLikeHeadphones(outLabel) },
      }));
    } catch {
      /* enumerateDevices unavailable */
    }
  }

  // ======================================================================
  // Targets
  // ======================================================================

  private rebuildTargets(): void {
    const lib = useLibrary.getState();
    const score = selectSelectedScore(lib);
    const interp = useInterpretation.getState();
    const mode = modeForInstrument(interp.instrument);
    const hand = usePractice.getState().hand;
    const settings = mode ? arrangementSettings(interp, MODE_INSTRUMENT[mode]) : null;
    const key = JSON.stringify([scoreId(score), mode, settings, mode === 'piano' ? hand : null]);
    if (key === this.targetsKey) return;
    this.targetsKey = key;

    const modeChanged = mode !== this.mode;
    const songChanged = score?.song_id !== this.score?.song_id;
    if (this.running && (modeChanged || songChanged || !score)) this.stop(songChanged ? 'song-changed' : 'mode-changed');

    this.mode = mode;
    this.score = score;
    this.arrangement = null;
    this.arrangeError = null;
    this.singTargets = [];
    this.pianoTargets = [];
    this.chordTargets = [];
    this.sections = score ? sectionSpans(score) : [];
    this.capo = 0;
    if (score && mode && settings) {
      try {
        const arr = arrange(score, settings);
        this.arrangement = arr;
        this.capo = arr.settings.capo ?? 0;
        if (mode === 'sing') this.singTargets = buildSingTargets(arr, score);
        else if (mode === 'piano') this.pianoTargets = buildPianoTargets(arr, score, hand);
        else this.chordTargets = buildChordTargets(arr, score);
      } catch (err) {
        this.arrangeError = err instanceof Error ? err.message : String(err);
        console.error('practice: arrange() failed', err);
      }
    }
    const wasRunning = this.running;
    this.createScorers();
    if (wasRunning) {
      this.beginTake();
      notify({ kind: 'info', title: 'Practice restarted', message: 'The arrangement changed, so scoring started over.' });
    }
    this.refreshBest();
    this.updateNotice();
    this.updateChromaLoop();
    if (modeChanged && this.views > 0) {
      // A visible panel switched mode (here or via the Interpretation panel): get its input ready.
      if (mode === 'piano') void this.midi.request();
      else this.maybeAutoOpenMic();
    }
  }

  private createScorers(): void {
    const s = usePractice.getState();
    this.singScorer = this.singTargets.length
      ? new SingScorer(this.singTargets, { toleranceCents: TOLERANCE_CENTS[s.tolerance] })
      : null;
    this.pianoMatcher = this.pianoTargets.length ? new PianoMatcher(this.pianoTargets) : null;
    this.guitarScorer = this.chordTargets.length ? new GuitarScorer(this.chordTargets) : null;
    this.groups = onsetGroups(this.pianoTargets);
    this.groupPtr = 0;
    this.waitingGroup = null;
    this.streak = 0;
    this.bestStreak = 0;
    if (this.singScorer) this.singScorer.onChange = (_i, st) => this.onJudged(st.status === 'hit', st.status === 'miss');
    if (this.pianoMatcher) {
      this.pianoMatcher.onChange = (_i, st) =>
        this.onJudged(st.status === 'perfect' || st.status === 'good', st.status === 'miss');
    }
    if (this.guitarScorer) this.guitarScorer.onChange = (_i, st) => this.onJudged(st.status === 'pass', st.status === 'fail');
    // Fresh scorers drop a pending wait: a take that was held for a chord is just running (paused) now.
    usePractice.setState((s) => ({ live: EMPTY_LIVE, waitingFor: null, phase: s.phase === 'waiting' ? 'running' : s.phase }));
    this.bump();
  }

  /** Number of targets that will be judged in the current mode. */
  scorableCount(): number {
    switch (this.mode) {
      case 'sing':
        return this.singTargets.filter((t) => t.scored).length;
      case 'piano':
        return this.pianoTargets.filter((t) => t.scored).length;
      case 'guitar':
        return this.chordTargets.filter((t) => t.scored).length;
      default:
        return 0;
    }
  }

  /** Why practice cannot start right now, or null. */
  blocker(): string | null {
    if (!this.score) {
      const lib = useLibrary.getState();
      if (!lib.selectedId) return 'Select a song in Files to practice it.';
      return 'This song has no score yet. Practice opens once the analysis has finished.';
    }
    if (!this.mode) return 'Choose Sing, Piano or Guitar to practice.';
    if (this.arrangeError) return `The arrangement could not be built: ${this.arrangeError}`;
    if (this.scorableCount() === 0) {
      if (this.mode === 'sing') return 'No vocal melody was found in this song.';
      if (this.mode === 'piano') return 'There are no piano notes to play for this arrangement and hand.';
      return 'No chords were found in this song.';
    }
    if (!engine.getState().loaded) return 'The song’s audio is still loading.';
    return null;
  }

  // ======================================================================
  // Start / stop
  // ======================================================================

  /** Start a take. `at`: where playback starts, when the caller just seeked there. */
  async start(at?: number): Promise<void> {
    this.init();
    if (this.running) return;
    this.rebuildTargets();
    const blocked = this.blocker();
    if (blocked) {
      notify({ kind: 'warn', title: 'Can’t start practice', message: blocked });
      return;
    }
    const mode = this.mode as PracticeMode;
    if (mode === 'piano') {
      await this.midi.request();
      if (this.midi.support === 'unsupported') {
        notify({ kind: 'error', title: 'No Web MIDI', message: 'This browser has no Web MIDI. Use Chrome or Edge to practice with a keyboard.' });
        return;
      }
      if (this.midi.support === 'denied' || this.midi.support === 'error') {
        notify({ kind: 'error', title: 'MIDI unavailable', message: this.midi.error ?? 'MIDI access failed.' });
        return;
      }
      if (this.midi.devices().filter((d) => d.connected).length === 0) {
        notify({ kind: 'warn', title: 'No MIDI keyboard', message: 'Connect a MIDI keyboard; notes you don’t play count as missed.' });
      }
      // The microphone is optional for piano; its calibration still helps.
    } else {
      const ok = await this.ensureMic(true);
      if (!ok) return;
    }
    if (this.running) return;

    const ctx = this.mic.context ?? engine.getContext();
    if (ctx && ctx.state === 'suspended') await ctx.resume().catch(() => undefined);
    const engineCtx = engine.getContext();
    if (engineCtx && engineCtx !== ctx && engineCtx.state === 'suspended') await engineCtx.resume().catch(() => undefined);

    this.createScorers();
    this.beginTake(at);
    this.trace.clear();
    this.strumTrace.clear();
    this.pressed.clear();
    this.flashes = [];
    this.clock.clear();
    this.clock.sample();
    this.prevHeard = null;
    this.running = true;
    this.takeStartedAt = Date.now();
    this.saveAndDuck();
    usePractice.setState({ phase: 'running', results: null, newBest: false });
    this.startLoops();
    if (!engine.isPlaying()) {
      try {
        await engine.play();
      } catch (err) {
        notify({ kind: 'error', title: 'Playback failed', message: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  /** Finish the take: pause, restore the mix, compute and store results. */
  stop(reason: 'user' | 'ended' | 'song-changed' | 'mode-changed' | 'calibrate' = 'user'): PracticeResults | null {
    if (!this.running) return null;
    this.running = false;
    this.takeRange = null;
    this.stopLoops();
    if (reason !== 'ended' && engine.isPlaying()) engine.pause();
    const heard = this.heardNow();
    this.singScorer?.flush();
    this.singScorer?.finalizeUntil(heard);
    if (this.pianoMatcher) this.pianoMatcher.advance(heard, engine.getState().speed);
    this.guitarScorer?.finalizeUntil(heard);
    this.waitingGroup = null;
    this.restoreMix();
    const results = this.buildResults();
    let newBest = false;
    if (results && results.judged > 0) {
      const upd = recordBest(results);
      newBest = upd.newOverall;
      usePractice.setState({ best: upd.entry });
      if (newBest && upd.previous) {
        notify({
          kind: 'success',
          title: `New best: ${Math.round((results.accuracy ?? 0) * 100)}%`,
          message: `Previous best was ${Math.round(upd.previous.accuracy * 100)}%.`,
        });
      }
    }
    usePractice.setState({
      phase: 'idle',
      waitingFor: null,
      results: results && results.judged > 0 ? results : usePractice.getState().results,
      newBest,
      live: this.liveStats(),
    });
    if (results && results.judged > 0 && reason !== 'song-changed') usePractice.getState().setSettings({ resultsOpen: true });
    return results;
  }

  async toggle(): Promise<void> {
    if (this.running) this.stop('user');
    else await this.start();
  }

  /** Loop a section (or clear the loop with null) and practice it. */
  async practiceSection(index: number | null): Promise<void> {
    this.init();
    if (index === null) {
      // A running take then judges the rest of the song again (see the engine listener in init()).
      engine.setLoopEnabled(false);
      return;
    }
    const s = this.sections[index];
    if (!s) return;
    const from = Math.max(0, s.start - this.prerollFor(s.start));
    engine.setLoop({ start: s.start, end: s.end });
    engine.setLoopEnabled(true);
    engine.seek(from);
    if (!this.running) {
      await this.start(from);
      return;
    }
    // Switching sections mid-take: a fresh take for the new range.
    this.createScorers();
    this.beginTake(from);
    this.trace.clear();
    this.strumTrace.clear();
    this.prevHeard = null;
    this.takeStartedAt = Date.now();
    usePractice.setState({ phase: 'running', waitingFor: null });
  }

  /**
   * Fresh scorers start judging from here: earlier piano targets are skipped
   * (sing and guitar scorers do the same on their first frame), and a loop
   * limits the take to its range.
   */
  private beginTake(at?: number): void {
    const from = at ?? this.heardNow();
    this.pianoMatcher?.begin(from, engine.getState().speed);
    this.restrictToLoop(from);
  }

  /**
   * With a loop on and the playhead before its end, the take is that range:
   * notes outside it (e.g. the bar of pre-roll) are not judged.
   */
  private restrictToLoop(from: number): void {
    this.takeRange = null;
    const st = engine.getState();
    if (!st.loopEnabled || !st.loop || from >= st.loop.end) return;
    const { start, end } = st.loop;
    this.takeRange = { start, end };
    this.singScorer?.restrictTo(start, end);
    this.pianoMatcher?.restrictTo(start, end);
    this.guitarScorer?.restrictTo(start, end);
  }

  /** The take's loop was switched off or replaced: everything from here on is judged again. */
  private liftRestriction(): void {
    this.takeRange = null;
    const from = this.heardNow();
    this.singScorer?.unrestrict(from);
    this.pianoMatcher?.unrestrict(from);
    this.guitarScorer?.unrestrict(from);
  }

  /** Loop range currently matching a section, or -1. */
  loopedSection(): number {
    const st = engine.getState();
    if (!st.loopEnabled || !st.loop) return -1;
    const loop = st.loop;
    return this.sections.findIndex((s) => Math.abs(s.start - loop.start) < 0.05 && Math.abs(s.end - loop.end) < 0.05);
  }

  private prerollFor(t: number): number {
    const bars = this.score?.bars ?? [];
    const prev = [...bars].reverse().find((b) => b.end_s <= t + 0.02);
    const dur = prev ? prev.end_s - prev.start_s : 2;
    return Math.min(3, Math.max(0.5, dur));
  }

  // ======================================================================
  // Latency
  // ======================================================================

  latency(): LatencyInputs {
    const s = usePractice.getState();
    return {
      roundTripMs: s.calibration.record?.roundTripMs ?? null,
      inputLatencyMs: this.mic.inputLatencyMs ?? DEFAULT_INPUT_LATENCY_MS,
      engineOutputMs: engine.getOutputLatency() * 1000,
      micTrimMs: s.micTrimMs,
      midiTrimMs: s.midiTrimMs,
    };
  }

  /** Song position the player hears right now, as MIDI scoring sees it. */
  heardNow(): number {
    this.clock.sample();
    return this.clock.atPerf(performance.now() - midiShiftSec(this.latency()) * 1000).song;
  }

  async calibrate(): Promise<void> {
    this.init();
    if (this.calibrationAbort) return;
    if (this.running) this.stop('calibrate');
    const ok = await this.ensureMic(true);
    if (!ok || !this.mic.context) return;
    const ctx = this.mic.context;
    if (engine.isPlaying()) engine.pause();
    const abort = new AbortController();
    this.calibrationAbort = abort;
    usePractice.setState((s) => ({ calibration: { ...s.calibration, status: 'running', progress: 0, message: 'Listening for test clicks…' } }));
    try {
      const run = await runCalibration(ctx, { onBlock: (cb) => this.mic.onBlock(cb) }, {
        signal: abort.signal,
        onProgress: (p) => usePractice.setState((s) => ({ calibration: { ...s.calibration, progress: p } })),
      });
      if (run.summary.ok) {
        const record: CalibrationRecord = {
          roundTripMs: Math.round(run.summary.roundTripMs * 10) / 10,
          spreadMs: Math.round(run.summary.spreadMs * 10) / 10,
          engineOutputMs: Math.round(engine.getOutputLatency() * 10000) / 10,
          sampleRate: run.sampleRate,
          measuredAt: new Date().toISOString(),
          label: this.mic.label,
        };
        setCalibration(this.calibrationKey(), record);
        usePractice.setState({ calibration: { status: 'idle', progress: 1, message: null, record } });
        notify({
          kind: 'success',
          title: `Latency ${Math.round(record.roundTripMs)} ms`,
          message: `Measured from ${run.summary.used} of ${run.summary.total} clicks (±${record.spreadMs.toFixed(1)} ms).`,
        });
      } else {
        usePractice.setState((s) => ({
          calibration: { ...s.calibration, status: 'failed', progress: 1, message: run.summary.reason },
        }));
        notify({ kind: 'warn', title: 'Calibration failed', message: run.summary.reason ?? undefined });
      }
    } catch (err) {
      const cancelled = err instanceof DOMException && err.name === 'AbortError';
      usePractice.setState((s) => ({
        calibration: {
          ...s.calibration,
          status: cancelled ? 'idle' : 'failed',
          message: cancelled ? null : `Calibration error: ${err instanceof Error ? err.message : String(err)}`,
        },
      }));
    } finally {
      this.calibrationAbort = null;
    }
  }

  cancelCalibration(): void {
    this.calibrationAbort?.abort();
  }

  /** Forget the measured latency for the current microphone. */
  clearCalibration(): void {
    setCalibration(this.calibrationKey(), null);
    usePractice.setState((s) => ({ calibration: { ...s.calibration, status: 'idle', message: null, record: null } }));
  }

  /** Apply the suggested MIDI trim from the last results. */
  applySuggestedTrim(): void {
    const r = usePractice.getState().results;
    if (!r?.suggestedTrimMs) return;
    const s = usePractice.getState();
    s.setSettings({ midiTrimMs: Math.max(-TRIM_LIMIT_MS, Math.min(TRIM_LIMIT_MS, s.midiTrimMs + r.suggestedTrimMs)) });
    usePractice.setState({ results: { ...r, suggestedTrimMs: null } });
  }

  private calibrationKey(): string {
    return this.mic.deviceId || usePractice.getState().micDeviceId || 'default';
  }

  private loadCalibrationRecord(): void {
    const record = getCalibration(this.calibrationKey());
    usePractice.setState((s) => ({ calibration: { ...s.calibration, record } }));
  }

  // ======================================================================
  // Microphone
  // ======================================================================

  private async ensureMic(userGesture: boolean): Promise<boolean> {
    if (this.opening) return this.opening;
    if (this.mic.isOpen && this.mic.context && this.mic.context.state !== 'closed') {
      if (userGesture && this.mic.context.state === 'suspended') await this.mic.context.resume().catch(() => undefined);
      this.syncMic();
      return true;
    }
    return this.openMic(usePractice.getState().micDeviceId, userGesture);
  }

  private openMic(deviceId: string | null, userGesture: boolean): Promise<boolean> {
    const p = (async () => {
      const ctx = this.audioContext();
      if (!ctx) {
        this.mic.reportError('This browser has no Web Audio, so it cannot listen to a microphone.');
        return false;
      }
      try {
        if (userGesture && ctx.state === 'suspended') await ctx.resume().catch(() => undefined);
        await this.mic.open(deviceId, ctx);
      } catch (err) {
        notify({ kind: 'error', title: 'Microphone unavailable', message: describeMicError(err) });
        if (err instanceof DOMException && err.name === 'NotAllowedError') {
          usePractice.setState((s) => ({ mic: { ...s.mic, permission: 'denied' } }));
        }
        return false;
      }
      this.tracker = new PitchTracker(ctx.sampleRate);
      this.clock.clear();
      usePractice.setState((s) => ({ mic: { ...s.mic, permission: 'granted' } }));
      await this.refreshDevices();
      this.loadCalibrationRecord();
      this.syncMic();
      this.updateChromaLoop();
      return true;
    })().catch((err: unknown) => {
      console.error('practice: opening the microphone failed', err);
      this.mic.reportError(`Could not open the microphone: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    });
    this.opening = p;
    void p.finally(() => {
      if (this.opening === p) this.opening = null;
    });
    return p;
  }

  /** The engine's context (shared clock), or a private one when the engine has none; null without Web Audio. */
  private audioContext(): AudioContext | null {
    const ec = engine.getContext();
    if (ec && ec.state !== 'closed') return ec;
    if (!this.fallbackCtx || this.fallbackCtx.state === 'closed') {
      const Ctor =
        globalThis.AudioContext ?? (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      try {
        this.fallbackCtx = new Ctor({ latencyHint: 'interactive' });
      } catch (err) {
        console.error('practice: could not create an AudioContext', err);
        return null;
      }
    }
    return this.fallbackCtx;
  }

  /** Move the recording graph onto the engine's context when it appears or changes. */
  private checkContext(): void {
    const ec = engine.getContext();
    if (ec === this.lastEngineCtx) return;
    this.lastEngineCtx = ec;
    if (!ec || ec.state === 'closed' || !this.mic.isOpen || this.mic.context === ec) return;
    if (this.running || this.calibrationAbort) return; // never switch clocks mid-take
    void this.mic
      .attach(ec)
      .then(() => {
        this.tracker = new PitchTracker(ec.sampleRate);
        this.clock.clear();
        if (this.fallbackCtx && this.fallbackCtx !== ec) {
          void this.fallbackCtx.close().catch(() => undefined);
          this.fallbackCtx = null;
        }
        this.syncMic();
      })
      .catch((err) => console.error('practice: could not move the microphone to the engine context', err));
  }

  private releaseInputs(): void {
    this.mic.close();
    this.tracker = null;
    this.stopChromaLoop();
    if (this.fallbackCtx) {
      void this.fallbackCtx.close().catch(() => undefined);
      this.fallbackCtx = null;
    }
    this.livePitch = null;
    this.syncMic();
  }

  private handleMicBlock(samples: Float32Array, startFrame: number): void {
    this.clock.sample();
    if (this.mode !== 'sing' || !this.tracker) return;
    const frames = this.tracker.push(samples, startFrame);
    if (frames.length === 0) return;
    const shift = micShiftSec(this.latency());
    const tol = TOLERANCE_CENTS[usePractice.getState().tolerance];
    for (const f of frames) {
      const r = this.clock.atContext(f.ctx - shift);
      const voiced = f.hz > 0;
      const midi = voiced ? hzToMidi(f.hz) : Number.NaN;
      const ti = this.singScorer ? this.singScorer.targetAt(r.song) : -1;
      const target = ti >= 0 ? this.singTargets[ti] : null;
      if (r.playing) {
        const last = this.trace.lastSong();
        if (Number.isFinite(last) && r.song < last - 0.1) this.trace.clear();
        if (voiced) {
          const ok = !!target && Math.abs(foldedCentsOff(midi, target.midi)) <= tol;
          this.trace.push(r.song, midi, ok);
        } else this.trace.push(r.song, Number.NaN, false);
      }
      if (voiced) {
        const reference = target ? target.midi : Math.round(midi);
        this.livePitch = {
          hz: f.hz,
          midi,
          cents: target ? foldedCentsOff(midi, target.midi) : (midi - reference) * 100,
          reference,
          hasTarget: !!target,
          levelDb: f.levelDb,
          at: performance.now(),
        };
      }
      if (this.running && this.singScorer) {
        this.singScorer.push({ t: f.ctx, song: r.song, hz: f.hz, speed: r.speed, playing: r.playing });
      }
    }
  }

  private updateChromaLoop(): void {
    const want = this.mode === 'guitar' && this.mic.isOpen;
    if (want && !this.chromaTimer) this.chromaTimer = setInterval(() => this.chromaTick(), CHROMA_INTERVAL_MS);
    else if (!want) this.stopChromaLoop();
  }

  private stopChromaLoop(): void {
    if (this.chromaTimer) clearInterval(this.chromaTimer);
    this.chromaTimer = null;
  }

  private chromaTick(): void {
    const analyser = this.mic.analyser;
    const ctx = this.mic.context;
    if (!analyser || !ctx || ctx.state !== 'running') return;
    const ctxNow = ctx.currentTime;
    if (ctxNow === this.lastChromaCtx) return;
    this.lastChromaCtx = ctxNow;
    if (!this.freqBuf || !this.timeBuf || this.freqBuf.length !== analyser.frequencyBinCount) {
      this.freqBuf = new Float32Array(analyser.frequencyBinCount);
      this.timeBuf = new Float32Array(analyser.fftSize);
    }
    const freq = this.freqBuf;
    const time = this.timeBuf;
    analyser.getFloatFrequencyData(freq);
    analyser.getFloatTimeDomainData(time);
    let sum = 0;
    for (let i = 0; i < time.length; i++) sum += time[i] * time[i];
    const rms = Math.sqrt(sum / time.length);
    const levelDb = rms > 0 ? 20 * Math.log10(rms) : -Infinity;
    const res = spectrumToChroma(freq, ctx.sampleRate);
    this.chroma.set(res.chroma);
    this.chromaLevelDb = levelDb;
    this.chromaAt = performance.now();
    this.clock.sample();
    const centre = ctxNow - analyser.fftSize / 2 / ctx.sampleRate;
    const r = this.clock.atContext(centre - micShiftSec(this.latency()));
    if (r.playing) {
      const last = this.strumTrace.lastSong();
      if (Number.isFinite(last) && r.song < last - 0.2) this.strumTrace.clear();
      const ci = this.guitarScorer ? this.guitarScorer.chordAt(r.song) : -1;
      const target = ci >= 0 ? this.chordTargets[ci] : null;
      const ok = !!target && target.scored && levelDb >= -50 && checkChord(res.chroma, target.pcs, { root: target.root }).pass;
      this.strumTrace.push(r.song, levelDb, ok);
    }
    if (!this.running || !this.guitarScorer) return;
    this.guitarScorer.push({ t: centre, song: r.song, chroma: res.chroma, levelDb, speed: r.speed, playing: r.playing });
  }

  // ======================================================================
  // MIDI
  // ======================================================================

  private handleMidi(e: MidiNoteEvent): void {
    if (e.type === 'off') {
      this.pressed.delete(e.midi);
      return;
    }
    this.pressed.set(e.midi, e.velocity);
    usePractice.setState((s) => ({ midi: { ...s.midi, lastNote: midiName(e.midi) } }));
    if (!this.running || this.mode !== 'piano' || !this.pianoMatcher) return;
    this.clock.sample();
    const r = this.clock.atPerf(e.time - midiShiftSec(this.latency()) * 1000);
    const m = this.pianoMatcher;

    if (this.waitingGroup) {
      const group = this.waitingGroup;
      const res = m.pressWhileWaiting(e.midi, r.song, group, r.speed);
      this.flash(e.midi, res.kind);
      if (res.kind === 'good') {
        if (group.every((i) => m.notes[i].status !== 'pending')) this.releaseWait();
        else usePractice.setState({ waitingFor: this.pendingMidis(group) });
      } else if (res.kind === 'wrong') {
        this.onJudged(false, true);
      }
      return;
    }
    if (!r.playing) return;
    const res = m.noteOn({ midi: e.midi, song: r.song, speed: r.speed });
    this.flash(e.midi, res.kind);
    if (res.kind === 'wrong' || res.kind === 'extra') this.onJudged(false, true);
  }

  private flash(midi: number, kind: PlayedKind): void {
    const now = performance.now();
    this.flashes = this.flashes.filter((f) => now - f.at < 600);
    this.flashes.push({ midi, kind, at: now });
  }

  private pendingMidis(group: number[]): number[] {
    const m = this.pianoMatcher;
    return group.filter((i) => m?.notes[i].status === 'pending').map((i) => this.pianoTargets[i].midi);
  }

  private releaseWait(): void {
    this.waitingGroup = null;
    usePractice.setState({ waitingFor: null, phase: this.running ? 'running' : 'idle' });
    if (this.running && !engine.isPlaying()) void engine.play();
  }

  // ======================================================================
  // Per-frame work while a take runs
  // ======================================================================

  private startLoops(): void {
    this.frameUnsub?.();
    this.frameUnsub = subscribeFrame(() => this.onFrame());
    this.updateChromaLoop();
  }

  private stopLoops(): void {
    this.frameUnsub?.();
    this.frameUnsub = null;
    if (this.liveTimer) {
      clearTimeout(this.liveTimer);
      this.liveTimer = null;
    }
  }

  private onFrame(): void {
    if (!this.running) return;
    const now = performance.now();
    const st = engine.getState();
    const heard = this.heardNow();
    const playing = engine.isPlaying() && !st.countingIn;

    if (this.mode === 'piano' && this.pianoMatcher) {
      const m = this.pianoMatcher;
      // The take's first moment of playback (after a count-in, or a pause and seek
      // before anything played): notes before it were never attempted.
      if (playing && !this.prevHeard) m.begin(heard, st.speed);
      if (this.prevHeard && playing) {
        // Resuming from a pause should continue where it stopped (the pause itself
        // may skip ahead by the output latency); anything else is a seek.
        const dt = this.prevHeard.paused ? 0 : (now - this.prevHeard.perf) / 1000;
        if (heard < this.prevHeard.song - 0.1) {
          m.jumpBack(heard, st.speed);
          this.waitingGroup = null;
          this.groupPtr = 0;
        } else if (heard > this.prevHeard.song + st.speed * dt + 0.3) {
          m.jumpForward(this.prevHeard.song, heard, st.speed);
        }
      }
      // Misses wait for key presses still on their way to the page (MIDI_SETTLE_SEC).
      if (playing) m.advance(heard - MIDI_SETTLE_SEC * st.speed, st.speed);
      if (usePractice.getState().waitMode) this.waitTick(heard, playing, st.speed);
      else if (this.waitingGroup) this.releaseWait();
    }
    if (playing) this.prevHeard = { song: heard, perf: now, paused: false };
    else if (this.prevHeard) this.prevHeard.paused = true;

    // The song played to its end: finish the take.
    if (!playing && !this.waitingGroup && st.duration > 0 && engine.getTime() >= st.duration - 0.05) {
      this.stop('ended');
    }
  }

  private waitTick(heard: number, playing: boolean, speed: number): void {
    const m = this.pianoMatcher;
    if (!m) return;
    if (this.waitingGroup) {
      // The player pressed play themselves: skip this chord (its notes are missed
      // once their window passes) instead of stopping on it again at once.
      if (playing) {
        if (this.groups[this.groupPtr] === this.waitingGroup) this.groupPtr++;
        this.waitingGroup = null;
        usePractice.setState({ waitingFor: null, phase: 'running' });
      }
      return;
    }
    if (!playing) return;
    while (this.groupPtr < this.groups.length) {
      const g = this.groups[this.groupPtr];
      const first = this.pianoTargets[g[0]];
      if (g.some((i) => m.notes[i].status === 'pending')) {
        if (first.start < heard - m.windowSong(speed)) {
          // Passed without waiting (e.g. wait mode switched on mid-song).
          this.groupPtr++;
          continue;
        }
        break;
      }
      this.groupPtr++;
    }
    const g = this.groups[this.groupPtr];
    if (!g) return;
    const start = this.pianoTargets[g[0]].start;
    // pause() holds at the position being rendered, which is ahead of what is heard by
    // the output latency: stop once the *rendered* position reaches the chord, so the
    // sound stops at the chord (not one output latency after it).
    if (renderedTime(speed) >= start - WAIT_STOP_EARLY_SEC * speed) {
      engine.pause();
      this.waitingGroup = g;
      usePractice.setState({ waitingFor: this.pendingMidis(g), phase: 'waiting' });
    }
  }

  // ======================================================================
  // Mix
  // ======================================================================

  private saveAndDuck(): void {
    this.restore = { source: null, stem: null, stemGain: null, duckedGain: null, countInBars: null };
    this.syncCountIn();
    this.ensureDuck();
  }

  /**
   * Lower the player's own stem (switching playback to stems), once that stem is
   * decoded: the engine decodes stems one by one after the mix, so a take that
   * starts right after loading gets its minus-one mix as soon as the stem is in.
   * Idempotent; remembers what to restore.
   */
  private ensureDuck(): void {
    const r = this.restore;
    if (!r || r.stem || !this.mode) return;
    const st = engine.getState();
    const stem = MODE_STEM[this.mode];
    if (!st.availableStems.includes(stem)) return;
    r.stem = stem;
    r.stemGain = st.stems[stem]?.gain ?? 1;
    if (st.source !== 'stems') {
      r.source = st.source;
      engine.setSource('stems');
    }
    this.applyDuck();
  }

  /**
   * Wait mode resumes the song at every chord, and a count-in before each
   * resume would be unbearable: while wait mode is on during a piano take the
   * count-in is off. Follows the Wait button mid-take; restored at stop.
   */
  private syncCountIn(): void {
    const r = this.restore;
    if (!r) return;
    const st = engine.getState();
    const suspend = this.mode === 'piano' && usePractice.getState().waitMode;
    if (suspend && r.countInBars === null && st.metronome.countInBars > 0) {
      r.countInBars = st.metronome.countInBars;
      engine.setMetronome({ countInBars: 0 });
    } else if (!suspend && r.countInBars !== null) {
      if (st.metronome.countInBars === 0) engine.setMetronome({ countInBars: r.countInBars });
      r.countInBars = null;
    }
  }

  private applyDuck(): void {
    const r = this.restore;
    if (!r?.stem || !this.mode) return;
    const gain = Math.max(0, Math.min(1, usePractice.getState().partLevel[this.mode]));
    engine.setStem(r.stem, { gain });
    r.duckedGain = gain;
  }

  /** Undo our mix changes, unless the player changed the same control meanwhile. */
  private restoreMix(): void {
    const r = this.restore;
    this.restore = null;
    if (!r) return;
    const st = engine.getState();
    if (r.stem && r.stemGain !== null) {
      const cur = st.stems[r.stem];
      if (cur && r.duckedGain !== null && Math.abs(cur.gain - r.duckedGain) < 1e-6) engine.setStem(r.stem, { gain: r.stemGain });
    }
    if (r.source && st.source === 'stems') engine.setSource(r.source);
    if (r.countInBars !== null && st.metronome.countInBars === 0) engine.setMetronome({ countInBars: r.countInBars });
  }

  private updateNotice(): void {
    const notes: string[] = [];
    if (this.mode && this.score) {
      const stem = MODE_STEM[this.mode];
      const st = engine.getState();
      if (st.loaded && st.pendingStems.includes(stem)) {
        notes.push(`The ${stem} stem is still loading; the original ${this.mode === 'sing' ? 'voice' : 'part'} stays audible until it is in.`);
      } else if (st.loaded && !st.availableStems.includes(stem)) {
        notes.push(
          this.mode === 'sing'
            ? 'The vocals stem is not separated yet, so the original voice stays in the mix.'
            : `No ${stem} stem: the original ${stem} part stays in the mix.`,
        );
      }
      // Targets are the sheet's (sounding) notes. With playback unlinked from the
      // sheet's key, what you hear is in another key than what you are scored on.
      const sheet = this.arrangement?.semitones ?? 0;
      if (st.loaded && this.arrangement && ((sheet - st.transpose) % 12 + 12) % 12 !== 0) {
        notes.push(`Playback is in another key (${semitoneLabel(st.transpose)}) than the sheet (${semitoneLabel(sheet)}); you are scored on the sheet.`);
      }
    }
    const notice = notes.length ? notes.join(' ') : null;
    if (usePractice.getState().notice !== notice) usePractice.setState({ notice });
  }

  // ======================================================================
  // Stats & results
  // ======================================================================

  private onJudged(hit: boolean, miss: boolean): void {
    if (hit) {
      this.streak++;
      this.bestStreak = Math.max(this.bestStreak, this.streak);
    } else if (miss) this.streak = 0;
    if (!this.liveTimer) {
      this.liveTimer = setTimeout(() => {
        this.liveTimer = null;
        usePractice.setState({ live: this.liveStats() });
      }, 80);
    }
  }

  liveStats(): LiveStats {
    const base = { streak: this.streak, bestStreak: this.bestStreak };
    if (this.mode === 'sing' && this.singScorer) {
      const s = this.singScorer.summary();
      return { ...base, judged: s.judged, hits: s.hits, accuracy: s.accuracy, detail: `${s.hits}/${s.judged} notes` };
    }
    if (this.mode === 'piano' && this.pianoMatcher) {
      const s = this.pianoMatcher.summary();
      return {
        ...base,
        judged: s.judged,
        hits: s.hits,
        accuracy: s.accuracy,
        detail: `${s.perfect} perfect · ${s.good} good · ${s.miss} missed · ${s.wrong + s.extra} wrong`,
      };
    }
    if (this.mode === 'guitar' && this.guitarScorer) {
      const s = this.guitarScorer.summary();
      return { ...base, judged: s.judged, hits: s.passes, accuracy: s.accuracy, detail: `${s.passes}/${s.judged} chords` };
    }
    return EMPTY_LIVE;
  }

  private buildResults(): PracticeResults | null {
    const mode = this.mode;
    const songId = this.score?.song_id;
    if (!mode || !songId) return null;
    const interp = useInterpretation.getState();
    const ps = usePractice.getState();
    const level = interp.level.charAt(0).toUpperCase() + interp.level.slice(1);
    let items: JudgedItem[] = [];
    let errors: { song: number }[] = [];
    let counts: PracticeResults['counts'] = [];
    let meanAbsCents: number | null = null;
    let settingsLabel = level;
    if (mode === 'sing' && this.singScorer) {
      const sc = this.singScorer;
      items = this.singTargets.map((t, i) => ({
        start: t.start,
        status: mapStatus(sc.notes[i].status),
        timingMs: sc.notes[i].status === 'hit' ? sc.notes[i].onsetMs : null,
      }));
      const sum = sc.summary();
      meanAbsCents = sum.meanAbsCents;
      counts = [
        { label: 'Hit', value: sum.hits, tone: 'ok' },
        { label: 'Missed', value: sum.misses, tone: 'bad' },
      ];
      settingsLabel = `${cap(ps.tolerance)} tolerance · ${level}`;
    } else if (mode === 'piano' && this.pianoMatcher) {
      const m = this.pianoMatcher;
      items = this.pianoTargets.map((t, i) => {
        const n = m.notes[i];
        const status = n.status === 'perfect' || n.status === 'good' ? 'hit' : n.status === 'miss' ? 'miss' : n.status;
        return { start: t.start, status: status as JudgedItem['status'], timingMs: n.errorMs };
      });
      errors = m.played.filter((p) => p.kind === 'wrong' || p.kind === 'extra').map((p) => ({ song: p.song }));
      const s = m.summary();
      counts = [
        { label: 'Perfect', value: s.perfect, tone: 'ok' },
        { label: 'Good', value: s.good, tone: 'good' },
        { label: 'Missed', value: s.miss, tone: 'bad' },
        { label: 'Wrong', value: s.wrong, tone: 'bad' },
        { label: 'Extra', value: s.extra, tone: 'bad' },
      ];
      const hand = ps.hand === 'both' ? 'Both hands' : ps.hand === 'right' ? 'Right hand' : 'Left hand';
      settingsLabel = `${hand} · ${level}${ps.waitMode ? ' · wait mode' : ''}`;
    } else if (mode === 'guitar' && this.guitarScorer) {
      const g = this.guitarScorer;
      items = this.chordTargets.map((t, i) => {
        const c = g.chords[i];
        const status = c.status === 'pass' ? 'hit' : c.status === 'fail' ? 'miss' : c.status;
        return { start: t.start, status: status as JudgedItem['status'], timingMs: c.passMs };
      });
      const s = g.summary();
      counts = [
        { label: 'Passed', value: s.passes, tone: 'ok' },
        { label: 'Failed', value: s.fails, tone: 'bad' },
      ];
      settingsLabel = `${level}${this.capo ? ` · capo ${this.capo}` : ''}`;
    } else return null;
    return computeResults({
      mode,
      songId,
      items,
      errors,
      sections: this.sections,
      startedAt: this.takeStartedAt,
      endedAt: Date.now(),
      counts,
      meanAbsCents,
      settingsLabel,
    });
  }

  private refreshBest(): void {
    const songId = this.score?.song_id;
    usePractice.setState({ best: songId && this.mode ? getBest(songId, this.mode) : null });
  }

  // ======================================================================
  // Store sync
  // ======================================================================

  private syncMic(): void {
    const m = this.mic;
    usePractice.setState((s) => ({
      mic: {
        ...s.mic,
        status: m.status,
        error: m.error,
        label: m.label,
        sampleRate: m.context?.sampleRate ?? null,
        degraded: m.degraded,
        suspended: !!m.context && m.context.state === 'suspended',
      },
    }));
    this.updateChromaLoop();
  }

  private syncMidi(): void {
    usePractice.setState((s) => ({
      midi: { ...s.midi, support: this.midi.support, error: this.midi.error, devices: this.midi.devices() },
    }));
  }
}

function mapStatus(s: string): JudgedItem['status'] {
  return s === 'hit' || s === 'miss' || s === 'pending' || s === 'skipped' || s === 'unscored' ? s : 'pending';
}

/** "+2 st", "−3 st", "0 st". */
function semitoneLabel(n: number): string {
  return `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n)} st`;
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const scoreIds = new WeakMap<object, number>();
let nextScoreId = 1;
/** Identity of a score object (a re-fetched score is a new object). */
function scoreId(score: Score | null): string | null {
  if (!score) return null;
  let id = scoreIds.get(score);
  if (!id) {
    id = nextScoreId++;
    scoreIds.set(score, id);
  }
  return `${score.song_id}#${id}`;
}

/** Dev/test hook next to the app's own (window.__overtone). */
function exposeDebugHook(session: PracticeSession): void {
  if (typeof window === 'undefined') return;
  const w = window as unknown as { __overtone?: Record<string, unknown> };
  // Extend the app's object in place (others may hold a reference to it).
  w.__overtone ??= {};
  Object.assign(w.__overtone, { practice: session, usePractice });
}

/** The app-wide practice session. */
export const practice = new PracticeSession();
