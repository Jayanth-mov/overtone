/**
 * The Web Audio engine (docs/spec.md §7.3). Implements `AudioEngine` from ./types.
 *
 * Signal flow
 *   direct voice  AudioBufferSource ─► voice gain ─┐
 *   stretch group StretchNode (all tracks of a source) ─► fade ─► split ─┤
 *                                                    ▼
 *   channel strip (one per track: 'mix' or a stem)  fader ─► mute/solo gate ─► master ─► destination
 *                                                      └─► meter (post-fader, pre-mute)
 *   metronome bus ─► master        guide bus ─► master        master ─► meter
 *
 * Timing model
 *   A Timeline (./clock) maps context time → song position. Every transport or
 *   playback change commits a segment at the context time where it becomes
 *   audible, and the graph is (re)scheduled from that same segment, so getTime()
 *   and the sound always agree. Speed 1 / transpose 0 plays the decoded buffers
 *   directly (bit-exact, cheapest); anything else runs through Signalsmith
 *   Stretch. Switching between the two crossfades (20 ms) at a sample-exact time.
 *   A lookahead scheduler (25 ms tick in a worker, 300 ms window) creates the
 *   direct voices for each linear piece of the timeline (loop wraps crossfade),
 *   the metronome clicks and the guide notes.
 */
import { api } from '../api/client';
import { CANONICAL_STEMS } from '../score/types';
import { AudibleClock, MIN_LOOP_S, Timeline, activeLoop, type ClockSegment, type Piece } from './clock';
import { registerTransportCommands } from './commands';
import { FadeParam } from './fade';
import { DEFAULT_STEM_MIX, clampGain, effectiveGains } from './mixing';
import { SILENT_METER, StereoMeter } from './meter';
import {
  clicksInPiece,
  cleanTimes,
  guideInPiece,
  makeGuideTrack,
  planCountIn,
  type ClickEvent,
  type GuideTrack,
} from './scheduler';
import { GuideVoice, createClickBuffers, type ClickBuffers } from './sounds';
import { StretchGroup, STRETCH_FADE_S } from './stretch';
import { createTicker, type Ticker } from './ticker';
import {
  DEFAULT_ENGINE_STATE,
  MAX_GAIN,
  MAX_SPEED,
  MAX_TRANSPOSE,
  MIN_SPEED,
  MIN_TRANSPOSE,
  type AudioEngine,
  type EngineState,
  type GuideNote,
  type GuideSettings,
  type LoopRange,
  type MeterReading,
  type MetronomeSettings,
  type PlaybackSource,
  type StemMix,
} from './types';

// --------------------------------------------------------------------------- //
// Tunables
// --------------------------------------------------------------------------- //

/** Crossfade for direct voices: transitions, loop wraps, seeks, pause (s). */
const FADE = 0.02;
/** Lead time for changes that only involve direct playback (s). */
const DIRECT_LEAD = 0.04;
/** pause() cuts the sound this far after the context's current time (s). */
const PAUSE_LEAD = 0.005;
/** Extra lead on top of the stretcher's own latency (message delivery + safety) (s). */
const STRETCH_MARGIN = 0.06;
/** How far ahead the scheduler creates voices, clicks and guide notes (s). */
const LOOKAHEAD = 0.3;
const TICK_MS = 25;
/** Earliest first count-in click after pressing play (s). */
const CLICK_LEAD = 0.08;
/** Level of the guide synth at volume 1 (it should sit under the music). */
const GUIDE_LEVEL = 0.5;
/** Default lead for stretch changes before the stretcher reports its latency (s). */
const DEFAULT_STRETCH_LATENCY = 0.15;

const PREFS_KEY = 'overtone.audio.prefs.v1';

type Mode = 'direct' | 'stretch' | 'varispeed';

/** A timeline segment plus everything the renderer needs to play it. */
interface PlanSegment extends ClockSegment {
  playing: boolean;
  source: PlaybackSource;
  semitones: number;
  mode: Mode;
  /** Tracks this segment plays (comma-joined names), so a newly decoded stem forces a new segment. */
  tracks: string;
}

interface Track {
  name: string;
  buffer: AudioBuffer;
  /** Fader (stem gain). */
  input: GainNode;
  /** Mute/solo gate. */
  gate: GainNode;
  meter: StereoMeter;
}

/** One pass of direct playback over a linear piece of the timeline. */
class DirectVoice {
  readonly start: number;
  end: number;
  private readonly ctl: ConstantSourceNode;
  private readonly ctlFade: FadeParam;
  private readonly sources: AudioBufferSourceNode[] = [];
  private readonly gains: GainNode[] = [];
  private stopped = false;

  constructor(ctx: AudioContext, tracks: Track[], start: number, end: number, offset: number, rate: number, fadeIn: boolean) {
    this.start = start;
    this.end = end;
    // One control signal drives every track's gain, so all fades are identical.
    this.ctl = ctx.createConstantSource();
    this.ctlFade = new FadeParam(this.ctl.offset, () => ctx.currentTime, 0);
    this.ctlFade.rampTo(start, 1, fadeIn ? FADE : 0);
    for (const t of tracks) {
      const src = ctx.createBufferSource();
      src.buffer = t.buffer;
      src.playbackRate.value = rate;
      const g = ctx.createGain();
      g.gain.value = 0;
      this.ctl.connect(g.gain);
      src.connect(g).connect(t.input);
      src.start(start, Math.max(0, Math.min(offset, t.buffer.duration)));
      this.sources.push(src);
      this.gains.push(g);
    }
    this.ctl.start(start);
    if (Number.isFinite(end)) this.fadeOutAt(end);
  }

  private fadeOutAt(t: number): void {
    this.ctlFade.rampTo(t, 0, FADE);
    const stopAt = t + FADE + 0.005;
    for (const s of this.sources) {
      try {
        s.stop(stopAt);
      } catch {
        /* older engines allow a single stop(); the fade still silences it */
      }
    }
    try {
      this.ctl.stop(stopAt);
    } catch {
      /* see above */
    }
    this.end = t;
  }

  /** End this voice at context time t with a crossfade (or drop it if it has not started). */
  cut(t: number): void {
    if (this.stopped || t >= this.end) return;
    if (t <= this.start) {
      this.dispose();
      return;
    }
    this.fadeOutAt(t);
  }

  finishedBy(t: number): boolean {
    return this.stopped || t > this.end + FADE + 0.05;
  }

  dispose(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {
        /* not started */
      }
      s.disconnect();
    }
    for (const g of this.gains) g.disconnect();
    try {
      this.ctl.stop();
    } catch {
      /* not started */
    }
    this.ctl.disconnect();
  }
}

interface ScheduledClick {
  node: AudioBufferSourceNode;
  time: number;
}

interface Prefs {
  masterGain: number;
  metronome: MetronomeSettings;
  guide: GuideSettings;
}

function loadPrefs(): Partial<Prefs> {
  try {
    const raw = globalThis.localStorage?.getItem(PREFS_KEY);
    if (!raw) return {};
    const p = JSON.parse(raw) as Partial<Prefs>;
    const out: Partial<Prefs> = {};
    if (typeof p.masterGain === 'number') out.masterGain = clampGain(p.masterGain);
    if (p.metronome && typeof p.metronome === 'object') {
      out.metronome = {
        enabled: !!p.metronome.enabled,
        volume: clamp01(Number(p.metronome.volume ?? DEFAULT_ENGINE_STATE.metronome.volume)),
        countInBars: clampInt(Number(p.metronome.countInBars ?? 0), 0, 8),
      };
    }
    if (p.guide && typeof p.guide === 'object') {
      out.guide = { enabled: !!p.guide.enabled, volume: clamp01(Number(p.guide.volume ?? DEFAULT_ENGINE_STATE.guide.volume)) };
    }
    return out;
  } catch {
    return {};
  }
}

function savePrefs(s: EngineState): void {
  try {
    const p: Prefs = { masterGain: s.masterGain, metronome: s.metronome, guide: s.guide };
    globalThis.localStorage?.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    /* storage unavailable */
  }
}

function clamp01(x: number): number {
  return Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0;
}

function clampInt(x: number, lo: number, hi: number): number {
  return Number.isFinite(x) ? Math.min(hi, Math.max(lo, Math.round(x))) : lo;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

/** Canonical stem order first, then any other names alphabetically. */
function sortStems(names: Iterable<string>): string[] {
  const order = new Map<string, number>(CANONICAL_STEMS.map((s, i) => [s, i]));
  return Array.from(new Set(names)).sort((a, b) => {
    const ia = order.get(a) ?? 99;
    const ib = order.get(b) ?? 99;
    return ia !== ib ? ia - ib : a.localeCompare(b);
  });
}

function sameLoop(a: LoopRange | null, b: LoopRange | null): boolean {
  return a === b || (!!a && !!b && a.start === b.start && a.end === b.end);
}

/** Debug/test hooks (not part of the AudioEngine contract). */
export interface EngineDebug {
  context(): AudioContext | null;
  /** Output of a track's channel strip (post mute/solo), for taps in tests. */
  trackOutput(name: string): AudioNode | null;
  masterOutput(): AudioNode | null;
  /** The metronome or guide-tone bus (before the master), for taps in tests. */
  busOutput(name: 'metronome' | 'guide'): AudioNode | null;
  audibleTime(): number;
  /** The plan segment in effect at context time t. */
  planAt(t: number): (ClockSegment & { playing: boolean; source: PlaybackSource; semitones: number; mode: Mode; tracks: string }) | null;
  stats(): { directVoices: number; guideVoices: number; clicks: number; stretchGroups: Array<{ key: string; channels: number; ready: boolean; latency: number }> };
  /** Lead time (s) a change of the current source needs before it is audible. */
  leadTime(): number;
}

// --------------------------------------------------------------------------- //
// Engine
// --------------------------------------------------------------------------- //

export class WebAudioEngine implements AudioEngine {
  private state: EngineState;
  private readonly listeners = new Set<(s: EngineState) => void>();

  private ctx: AudioContext | null = null;
  private clock: AudibleClock | null = null;
  private masterGainNode: GainNode | null = null;
  private masterMeter: StereoMeter | null = null;
  private metronomeBus: GainNode | null = null;
  private guideBus: GainNode | null = null;
  private clickBuffers: ClickBuffers | null = null;

  private readonly tracks = new Map<string, Track>();
  private stretchGroups: StretchGroup[] = [];
  private stretchUnavailable: string | null = null;

  private readonly timeline: Timeline<PlanSegment>;
  private directVoices: DirectVoice[] = [];
  private guideVoices: GuideVoice[] = [];
  private clicks: ScheduledClick[] = [];
  private countInClicks: ScheduledClick[] = [];
  /** Context time at which the song starts after a count-in (countingIn until it is audible). */
  private countInEnd = -Infinity;

  /** Scheduler bookkeeping: events are planned for context times < plannedUntil. */
  private plannedUntil = 0;
  /** Direct voices exist for context times < voiceCoveredUntil. */
  private voiceCoveredUntil = 0;
  /** Last cut time: guide notes sounding there are re-triggered. */
  private lastCut = -1;
  /** During a continuous re-plan: guide voices sounding at the cut, to be continued rather than re-attacked. */
  private guideCarry: GuideVoice[] = [];

  private beats: number[] = [];
  private downbeats: number[] = [];
  private guideTrack: GuideTrack = makeGuideTrack([]);

  private playStartPos = 0;
  private preparingCount = 0;
  /** Bumped by every transport action; async play() steps abort when it changes. */
  private opSeq = 0;
  private loadGen = 0;
  private loadAbort: AbortController | null = null;
  private mixReady: Promise<void> | null = null;
  private stemQueue: Promise<void> = Promise.resolve();
  private readonly ticker: Ticker;

  readonly debug: EngineDebug;

  constructor() {
    const prefs = loadPrefs();
    this.state = {
      ...DEFAULT_ENGINE_STATE,
      masterGain: prefs.masterGain ?? DEFAULT_ENGINE_STATE.masterGain,
      metronome: prefs.metronome ?? DEFAULT_ENGINE_STATE.metronome,
      guide: prefs.guide ?? DEFAULT_ENGINE_STATE.guide,
    };
    this.timeline = new Timeline<PlanSegment>(this.holdSegment(0, 0));
    this.ticker = createTicker(TICK_MS, () => this.tick());
    // Callers pass methods around unbound (e.g. useSyncExternalStore(engine.subscribe)).
    for (const key of [
      'load', 'addStems', 'unload', 'play', 'pause', 'stop', 'toggle', 'seek', 'getTime', 'getRenderedTime', 'isPlaying',
      'setSpeed', 'setTranspose', 'setLoop', 'setLoopEnabled', 'setSource', 'setStem', 'setMasterGain',
      'setBeatGrid', 'setGuideNotes', 'setMetronome', 'setGuide', 'getMasterMeter', 'getStemMeter',
      'getContext', 'getOutputLatency', 'getState', 'subscribe',
    ] as const) {
      const fn = this[key] as (...args: unknown[]) => unknown;
      (this as unknown as Record<string, unknown>)[key] = fn.bind(this);
    }
    this.debug = {
      context: () => this.ctx,
      trackOutput: (name) => this.tracks.get(name)?.gate ?? null,
      masterOutput: () => this.masterGainNode,
      busOutput: (name) => (name === 'metronome' ? this.metronomeBus : this.guideBus),
      audibleTime: () => this.audibleNow(),
      planAt: (t) => ({ ...this.timeline.at(t) }),
      stats: () => ({
        directVoices: this.directVoices.length,
        guideVoices: this.guideVoices.length,
        clicks: this.clicks.length,
        stretchGroups: this.stretchGroups.map((g) => ({ key: g.key, channels: g.channels, ready: g.ready, latency: g.latency })),
      }),
      leadTime: () => this.leadFor(this.desiredMode(this.state.source), this.state.source),
    };
  }

  // ------------------------------------------------------------------------ //
  // State
  // ------------------------------------------------------------------------ //

  getState(): EngineState {
    return this.state;
  }

  subscribe(listener: (state: EngineState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private set(patch: Partial<EngineState>): void {
    let changed = false;
    for (const k of Object.keys(patch) as Array<keyof EngineState>) {
      if (this.state[k] !== patch[k]) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    this.state = { ...this.state, ...patch };
    this.emit();
    if ('masterGain' in patch || 'metronome' in patch || 'guide' in patch) savePrefs(this.state);
  }

  private emit(): void {
    for (const l of Array.from(this.listeners)) {
      try {
        l(this.state);
      } catch (err) {
        console.error('[audio] state listener failed', err);
      }
    }
  }

  // ------------------------------------------------------------------------ //
  // Context and graph
  // ------------------------------------------------------------------------ //

  getContext(): AudioContext | null {
    return this.ensureContext();
  }

  getOutputLatency(): number {
    return this.clock?.latency() ?? 0;
  }

  private ensureContext(): AudioContext | null {
    if (this.ctx) return this.ctx;
    const Ctor: typeof AudioContext | undefined =
      globalThis.AudioContext ?? (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    let ctx: AudioContext;
    try {
      ctx = new Ctor({ latencyHint: 'interactive' });
    } catch (err) {
      console.error('[audio] could not create an AudioContext', err);
      return null;
    }
    this.ctx = ctx;
    this.clock = new AudibleClock(ctx);
    const master = ctx.createGain();
    master.gain.value = this.state.masterGain;
    master.connect(ctx.destination);
    this.masterGainNode = master;
    this.masterMeter = new StereoMeter(ctx);
    master.connect(this.masterMeter.input);
    this.metronomeBus = ctx.createGain();
    this.metronomeBus.gain.value = this.state.metronome.volume;
    this.metronomeBus.connect(master);
    this.guideBus = ctx.createGain();
    this.guideBus.gain.value = this.state.guide.volume * GUIDE_LEVEL;
    this.guideBus.connect(master);
    this.clickBuffers = createClickBuffers(ctx);
    // The context starts its clock at 0: restart the timeline there, keeping the position.
    this.timeline.reset(this.holdSegment(0, this.timeline.last().song));
    return ctx;
  }

  private createTrack(name: string, buffer: AudioBuffer): Track {
    const ctx = this.ctx!;
    const input = ctx.createGain();
    // Strips are stereo: a mono source is up-mixed so both meter channels show it.
    input.channelCount = 2;
    input.channelCountMode = 'explicit';
    input.channelInterpretation = 'speakers';
    const gate = ctx.createGain();
    const meter = new StereoMeter(ctx);
    input.connect(gate).connect(this.masterGainNode!);
    input.connect(meter.input);
    const track: Track = { name, buffer, input, gate, meter };
    this.tracks.set(name, track);
    this.applyMix(name);
    return track;
  }

  private removeTrack(name: string): void {
    const t = this.tracks.get(name);
    if (!t) return;
    t.input.disconnect();
    t.gate.disconnect();
    t.meter.disconnect();
    this.tracks.delete(name);
  }

  /**
   * Push fader / mute / solo / master values to the graph, smoothed (no zipper
   * noise or clicks). `fresh` names a track that was just created: its values
   * are set immediately (it is not sounding yet); the others keep gliding, so
   * a stem arriving mid-playback never snaps a fade or mute that is in progress.
   */
  private applyMix(fresh?: string): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const now = ctx.currentTime;
    const setParam = (p: AudioParam, v: number, immediate: boolean) => {
      if (immediate) {
        p.cancelScheduledValues(0);
        p.value = v;
      } else p.setTargetAtTime(v, now, 0.012);
    };
    const s = this.state;
    const stemNames = s.availableStems;
    const gains = effectiveGains(s.stems, stemNames);
    for (const [name, t] of this.tracks) {
      const immediate = name === fresh;
      if (name === 'mix') {
        setParam(t.input.gain, clampGain(s.mixChannel.gain), immediate);
        setParam(t.gate.gain, s.mixChannel.muted ? 0 : 1, immediate);
      } else {
        const mix = s.stems[name] ?? DEFAULT_STEM_MIX;
        setParam(t.input.gain, clampGain(mix.gain), immediate);
        setParam(t.gate.gain, (gains[name] ?? 0) > 0 ? 1 : 0, immediate);
      }
    }
    if (this.masterGainNode) setParam(this.masterGainNode.gain, clampGain(s.masterGain), false);
    if (this.metronomeBus) setParam(this.metronomeBus.gain, clamp01(s.metronome.volume), false);
    if (this.guideBus) setParam(this.guideBus.gain, clamp01(s.guide.volume) * GUIDE_LEVEL, false);
  }

  // ------------------------------------------------------------------------ //
  // Loading
  // ------------------------------------------------------------------------ //

  async load(songId: string, opts: { stems: string[]; duration?: number }): Promise<void> {
    const wanted = sortStems(opts.stems ?? []);
    if (this.state.songId === songId && (this.state.loaded || this.state.loading) && this.mixReady) {
      const missing = wanted.filter((s) => !this.state.availableStems.includes(s) && !this.state.pendingStems.includes(s));
      if (missing.length) void this.addStems(missing);
      return this.mixReady;
    }
    this.unloadInternal();
    const gen = ++this.loadGen;
    const abort = new AbortController();
    this.loadAbort = abort;
    this.set({
      songId,
      loading: true,
      loaded: false,
      error: null,
      duration: opts.duration && opts.duration > 0 ? opts.duration : 0,
      pendingStems: wanted,
    });
    const ctx = this.ensureContext();
    if (!ctx) {
      this.set({ loading: false, pendingStems: [], error: 'Web Audio is not available in this browser.' });
      return;
    }
    this.mixReady = (async () => {
      try {
        const buffer = await this.fetchAndDecode(api.audioUrl(songId, 'mix'), abort.signal);
        if (gen !== this.loadGen) return;
        this.createTrack('mix', buffer);
        // Keep a seek made while decoding (the timeline started at 0 for this song).
        const pos = Math.min(Math.max(0, this.timeline.last().song), buffer.duration);
        this.timeline.reset(this.holdSegment(this.audibleNow(), pos));
        this.set({ loaded: true, loading: false, duration: buffer.duration });
      } catch (err) {
        if (gen !== this.loadGen || isAbort(err)) return;
        this.set({ loading: false, pendingStems: [], error: `Could not load the song audio: ${errorMessage(err)}` });
        return;
      }
      if (wanted.length) void this.queueStems(gen, wanted, abort.signal);
    })();
    return this.mixReady;
  }

  async addStems(stems: string[]): Promise<void> {
    const gen = this.loadGen;
    if (!this.state.songId || !this.loadAbort) return;
    if (this.mixReady) await this.mixReady;
    if (gen !== this.loadGen || !this.state.loaded) return;
    const fresh = sortStems(stems).filter((s) => s !== 'mix' && !this.tracks.has(s));
    if (!fresh.length) return;
    this.set({ pendingStems: sortStems([...this.state.pendingStems, ...fresh]) });
    return this.queueStems(gen, fresh, this.loadAbort.signal);
  }

  /** Decode stems one at a time (keeps peak memory down), in canonical order. */
  private queueStems(gen: number, stems: string[], signal: AbortSignal): Promise<void> {
    const run = async () => {
      for (const name of stems) {
        if (gen !== this.loadGen || signal.aborted) return;
        if (this.tracks.has(name)) {
          this.set({ pendingStems: this.state.pendingStems.filter((s) => s !== name) });
          continue;
        }
        try {
          const buffer = await this.fetchAndDecode(api.audioUrl(this.state.songId!, name), signal);
          if (gen !== this.loadGen) return;
          const mix = this.tracks.get('mix');
          if (mix && Math.abs(buffer.length - mix.buffer.length) > Math.round(0.002 * buffer.sampleRate)) {
            console.warn(`[audio] stem "${name}" has ${buffer.length} frames, the mix ${mix.buffer.length}`);
          }
          this.createTrack(name, buffer);
          const stems = { ...this.state.stems };
          if (!stems[name]) stems[name] = { ...DEFAULT_STEM_MIX };
          this.set({
            availableStems: sortStems([...this.state.availableStems, name]),
            stems,
            pendingStems: this.state.pendingStems.filter((s) => s !== name),
          });
          // Solo rules now include this stem: set it up at once, the others glide.
          this.applyMix(name);
          this.onStemsChanged();
        } catch (err) {
          if (gen !== this.loadGen || isAbort(err)) return;
          this.set({
            pendingStems: this.state.pendingStems.filter((s) => s !== name),
            error: `Could not load the ${name} stem: ${errorMessage(err)}`,
          });
        }
      }
    };
    this.stemQueue = this.stemQueue.then(run, run);
    return this.stemQueue;
  }

  private async fetchAndDecode(url: string, signal: AbortSignal): Promise<AudioBuffer> {
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`);
    const data = await res.arrayBuffer();
    if (signal.aborted) throw new DOMException('aborted', 'AbortError');
    try {
      return await this.ctx!.decodeAudioData(data);
    } catch (err) {
      throw new Error(`cannot decode audio (${errorMessage(err)})`);
    }
  }

  unload(): void {
    this.unloadInternal();
    this.set({
      ...DEFAULT_ENGINE_STATE,
      masterGain: this.state.masterGain,
      metronome: this.state.metronome,
      guide: this.state.guide,
    });
  }

  private unloadInternal(): void {
    this.opSeq++;
    this.loadGen++;
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.mixReady = null;
    this.stopAllAudio();
    for (const g of this.stretchGroups) g.dispose();
    this.stretchGroups = [];
    // A failed stretcher (e.g. a processor error on one song) falls back to varispeed for
    // that song only: the next song gets a fresh attempt.
    this.stretchUnavailable = null;
    for (const name of Array.from(this.tracks.keys())) this.removeTrack(name);
    this.timeline.reset(this.holdSegment(this.audibleNow(), 0));
    this.playStartPos = 0;
    this.ticker.stop();
    if (this.state.songId !== null || this.state.loaded) {
      this.set({
        songId: null,
        loaded: false,
        loading: false,
        playing: false,
        countingIn: false,
        duration: 0,
        source: 'mix',
        speed: 1,
        transpose: 0,
        loop: null,
        loopEnabled: false,
        availableStems: [],
        stems: {},
        pendingStems: [],
        preparing: false,
        mixChannel: { ...DEFAULT_STEM_MIX },
        error: null,
      });
    }
  }

  // ------------------------------------------------------------------------ //
  // Clock
  // ------------------------------------------------------------------------ //

  private audibleNow(): number {
    return this.clock ? this.clock.now() : 0;
  }

  getTime(): number {
    if (!this.ctx) return this.timeline.last().song;
    // The position clamps at the end of the song; the scheduler tick flips `playing` off there.
    return this.timeline.songAt(this.audibleNow());
  }

  getRenderedTime(): number {
    if (!this.ctx) return this.timeline.last().song;
    // What pause() would hold at (never behind the audible position).
    return this.timeline.songAt(Math.max(this.audibleNow(), this.ctx.currentTime + PAUSE_LEAD));
  }

  isPlaying(): boolean {
    return this.state.playing;
  }

  private holdSegment(ctx: number, song: number): PlanSegment {
    return {
      ctx,
      song,
      rate: 0,
      loop: null,
      end: Math.max(this.state?.duration ?? 0, song),
      playing: false,
      source: this.state?.source ?? 'mix',
      semitones: 0,
      mode: 'direct',
      tracks: '',
    };
  }

  /**
   * The loop in force: the loop range while looping is on, or the whole song
   * when looping is on without a range (the Playback panel shows "Whole song").
   */
  private effectiveLoop(): LoopRange | null {
    const s = this.state;
    if (!s.loopEnabled) return null;
    if (s.loop) return s.loop;
    return s.duration > 0 ? { start: 0, end: s.duration } : null;
  }

  private playSegment(ctx: number, song: number, mode: Mode): PlanSegment {
    const s = this.state;
    const source = this.effectiveSource();
    return {
      ctx,
      song,
      rate: mode === 'direct' ? 1 : s.speed,
      loop: this.effectiveLoop(),
      end: s.duration,
      playing: true,
      source,
      semitones: mode === 'stretch' ? s.transpose : 0,
      mode,
      tracks: this.groupTracks(source)
        .map((t) => t.name)
        .join(','),
    };
  }

  private quantize(t: number): number {
    const sr = this.ctx?.sampleRate ?? 48000;
    return Math.ceil(t * sr) / sr;
  }

  // ------------------------------------------------------------------------ //
  // Modes and the stretcher
  // ------------------------------------------------------------------------ //

  /**
   * The source actually played. Switching to 'stems' waits until every requested
   * stem has been decoded (a partial set would sound wrong; the mix plays until
   * then). Stems that are already playing keep playing while extra stems decode;
   * those join when ready.
   */
  private effectiveSource(): PlaybackSource {
    const s = this.state;
    if (s.source !== 'stems' || s.availableStems.length === 0) return 'mix';
    if (s.pendingStems.length === 0) return 'stems';
    const cur = this.timeline.last();
    return cur.playing && cur.source === 'stems' ? 'stems' : 'mix';
  }

  private groupTracks(source: PlaybackSource): Track[] {
    if (source === 'mix') {
      const m = this.tracks.get('mix');
      return m ? [m] : [];
    }
    return this.state.availableStems.map((n) => this.tracks.get(n)).filter((t): t is Track => !!t);
  }

  private desiredMode(_source: PlaybackSource): Mode {
    const s = this.state;
    if (s.speed === 1 && s.transpose === 0) return 'direct';
    return this.stretchUnavailable ? 'varispeed' : 'stretch';
  }

  private stretchFor(source: PlaybackSource): StretchGroup | null {
    const key = StretchGroup.keyFor(source, this.groupTracks(source).map((t) => t.name));
    return this.stretchGroups.find((g) => !g.retired && g.key === key) ?? null;
  }

  private leadFor(mode: Mode, source: PlaybackSource): number {
    if (mode !== 'stretch') return DIRECT_LEAD;
    const g = this.stretchFor(source);
    return (g?.ready ? g.latency : DEFAULT_STRETCH_LATENCY) + STRETCH_MARGIN;
  }

  /**
   * Make sure the stretcher for `source` is ready. Resolves false (and switches
   * to varispeed) if it cannot be created.
   */
  private async ensureStretch(source: PlaybackSource): Promise<boolean> {
    if (this.stretchUnavailable) return false;
    const ctx = this.ctx;
    if (!ctx) return false;
    let group = this.stretchFor(source);
    if (!group) {
      const tracks = this.groupTracks(source);
      if (!tracks.length) return false;
      // Older groups for the same source stay until the next transition fades them out;
      // the tick disposes them afterwards (it keeps running while any are retired).
      for (const g of this.stretchGroups) if (g.source === source) g.retired = true;
      if (this.stretchGroups.some((g) => g.retired)) this.ticker.start();
      group = new StretchGroup(
        ctx,
        source,
        tracks.map((t) => ({ name: t.name, buffer: t.buffer, destination: t.input })),
        (g, message) => this.onStretchFailure(g, message),
      );
      this.stretchGroups.push(group);
    }
    if (group.ready) return true;
    const gen = this.loadGen;
    this.preparingCount++;
    this.set({ preparing: true });
    try {
      await group.prepare();
      return gen === this.loadGen;
    } catch (err) {
      this.stretchGroups = this.stretchGroups.filter((g) => g !== group);
      if (gen !== this.loadGen || group.retired || errorMessage(err) === 'cancelled') return false;
      this.stretchUnavailable = errorMessage(err);
      console.error('[audio] time-stretch unavailable', err);
      this.set({ error: `Time-stretch is unavailable (${this.stretchUnavailable}); speed changes will also change pitch.` });
      return false;
    } finally {
      this.preparingCount = Math.max(0, this.preparingCount - 1);
      this.set({ preparing: this.preparingCount > 0 });
    }
  }

  /** The stretch processor failed while running: fall back (varispeed) without stopping playback. */
  private onStretchFailure(group: StretchGroup, message: string): void {
    if (!this.stretchGroups.includes(group)) return;
    this.stretchGroups = this.stretchGroups.filter((g) => g !== group);
    group.dispose();
    this.stretchUnavailable = message;
    this.set({ error: `Time-stretch stopped (${message}); speed changes will also change pitch.` });
    const ctx = this.ctx;
    if (!ctx || !this.state.playing) return;
    const at = this.quantize(ctx.currentTime + DIRECT_LEAD);
    const pending = this.timeline.last();
    const start = pending.playing && pending.ctx > at ? pending.ctx : at;
    this.timeline.commit(this.playSegment(start, this.timeline.songAt(start), this.currentPlayMode(this.effectiveSource())));
    this.replan(at, true);
  }

  // ------------------------------------------------------------------------ //
  // Transport
  // ------------------------------------------------------------------------ //

  async play(): Promise<void> {
    if (!this.state.loaded || this.state.playing) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const op = ++this.opSeq;
    this.set({ playing: true, countingIn: this.state.metronome.countInBars > 0 });
    if (ctx.state !== 'running') {
      try {
        // resume() stays pending while Chrome's autoplay policy blocks audio.
        await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 1500))]);
      } catch (err) {
        console.warn('[audio] could not resume the AudioContext', err);
      }
      if (op !== this.opSeq) return;
      if ((ctx.state as string) !== 'running') {
        this.set({ playing: false, countingIn: false, error: 'The browser blocked audio. Click anywhere in the page, then press Play again.' });
        return;
      }
      if (this.state.error?.startsWith('The browser blocked audio')) this.set({ error: null });
    }
    if (op !== this.opSeq) return;
    // Prepare the stretcher first when needed (retrying if it was replaced meanwhile,
    // e.g. because stems arrived during the upload).
    for (let attempt = 0; attempt < 3; attempt++) {
      const source = this.effectiveSource();
      if (this.desiredMode(source) !== 'stretch' || this.stretchFor(source)?.ready) break;
      await this.ensureStretch(source);
      if (op !== this.opSeq) return;
    }
    this.startPlayback(this.positionForPlay());
  }

  /** play() was called but has not committed its start yet (resuming the context or preparing the stretcher). */
  private playPending(): boolean {
    return this.state.playing && !this.timeline.last().playing;
  }

  /**
   * Where play() starts: the playhead; the loop start when the playhead is past
   * an enabled loop (it would never be heard otherwise); 0 at the end of the
   * song. A playhead BEFORE the loop is kept: playback rolls into the loop
   * (practice mode relies on this for its pre-roll before a looped section).
   */
  private positionForPlay(): number {
    const s = this.state;
    let pos = this.ctx ? this.timeline.songAt(this.audibleNow()) : this.timeline.last().song;
    const loop = this.effectiveLoop();
    if (loop && loop.end - loop.start >= MIN_LOOP_S && pos >= loop.end) pos = loop.start;
    if (s.duration > 0 && pos >= s.duration - 1e-3) pos = loop ? loop.start : 0;
    return Math.max(0, pos);
  }

  /** Commit the start of playback at `pos` (with count-in when configured) and schedule it. */
  private startPlayback(pos: number): void {
    const ctx = this.ctx!;
    const source = this.effectiveSource();
    const wanted = this.desiredMode(source);
    const mode: Mode = wanted === 'stretch' && !this.stretchFor(source)?.ready ? 'direct' : wanted;
    const now = ctx.currentTime;
    const lead = this.leadFor(mode, source);
    const bars = this.state.metronome.countInBars;
    let startAt = now + lead;
    let countIn: ClickEvent[] = [];
    if (bars > 0) {
      const plan = planCountIn({
        now,
        startPos: pos,
        speed: mode === 'direct' ? 1 : this.state.speed,
        bars,
        beats: this.beats,
        downbeats: this.downbeats,
        clickLead: CLICK_LEAD,
        minLead: lead,
      });
      startAt = plan.songStart;
      countIn = plan.clicks;
    }
    startAt = this.quantize(startAt);
    this.playStartPos = pos;
    this.cancelCountIn();
    this.timeline.commit(this.holdSegment(this.audibleNow(), pos));
    this.timeline.commit(this.playSegment(startAt, pos, mode));
    this.replan(now);
    for (const c of countIn) this.scheduleClick(c, this.countInClicks);
    this.countInEnd = countIn.length ? startAt : -Infinity;
    this.set({ playing: true, countingIn: countIn.length > 0, error: this.state.error });
    this.ticker.start();
    if (mode !== wanted) {
      // The stretcher is not ready (rare): start as is and switch over once it is.
      const op = this.opSeq;
      void this.ensureStretch(source).then(() => {
        if (op === this.opSeq && this.state.playing) this.applyPlaybackChange(false);
      });
    }
  }

  pause(): void {
    this.opSeq++;
    if (!this.state.playing) return;
    const ctx = this.ctx;
    if (!ctx) {
      this.set({ playing: false, countingIn: false });
      return;
    }
    const cutAt = ctx.currentTime + PAUSE_LEAD;
    const pos = this.timeline.songAt(cutAt);
    this.timeline.commit(this.holdSegment(this.audibleNow(), pos));
    this.replan(cutAt);
    this.cancelCountIn();
    this.set({ playing: false, countingIn: false });
  }

  stop(): void {
    this.pause();
    this.seek(this.playStartPos);
  }

  async toggle(): Promise<void> {
    if (this.state.playing) this.pause();
    else await this.play();
  }

  seek(seconds: number): void {
    const dur = this.state.duration;
    let pos = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
    if (dur > 0) pos = Math.min(pos, dur);
    const ctx = this.ctx;
    // Stopped, or play() still starting up (resuming / preparing the stretcher): just
    // move the playhead; a pending play() starts from it.
    if (!ctx || !this.state.playing || this.playPending()) {
      const hold = this.holdSegment(this.audibleNow(), pos);
      // Nothing is scheduled from the timeline while stopped (and the tick that
      // prunes it is not running), so scrubbing the playhead must not pile up
      // segments: start afresh. A pending play() only ever adds holds.
      if (!this.state.playing) this.timeline.reset(hold);
      else {
        this.timeline.commit(hold);
        this.timeline.prune(hold.ctx - 1);
      }
      this.emit();
      return;
    }
    if (this.state.countingIn || this.timeline.last().ctx > ctx.currentTime + LOOKAHEAD) {
      // Seeking during a count-in restarts the count-in from the new position.
      this.restartPlayback(pos);
      return;
    }
    const source = this.effectiveSource();
    const mode = this.currentPlayMode(source);
    const now = ctx.currentTime;
    const startAt = this.quantize(now + this.leadFor(mode, source));
    this.timeline.commit(this.holdSegment(this.audibleNow(), pos));
    this.timeline.commit(this.playSegment(startAt, pos, mode));
    this.replan(now + 0.005);
    this.emit();
  }

  /** Stop and start again from `pos` (used when a count-in has to be re-planned). */
  private restartPlayback(pos: number): void {
    const ctx = this.ctx!;
    const cutAt = ctx.currentTime + 0.005;
    this.timeline.commit(this.holdSegment(this.audibleNow(), pos));
    this.replan(cutAt);
    this.cancelCountIn();
    const source = this.effectiveSource();
    if (this.desiredMode(source) === 'stretch' && !this.stretchFor(source)?.ready) {
      const op = ++this.opSeq;
      void this.ensureStretch(source).then(() => {
        if (op === this.opSeq && this.state.playing) this.startPlayback(pos);
      });
      return;
    }
    this.startPlayback(pos);
  }

  /** The mode playback can use right now (stretch only once its group is ready). */
  private currentPlayMode(source: PlaybackSource): Mode {
    const want = this.desiredMode(source);
    if (want !== 'stretch') return want;
    if (this.stretchFor(source)?.ready) return 'stretch';
    // Not ready yet: keep playing the way we are (the change is applied when it is).
    const cur = this.timeline.last();
    return cur.playing ? cur.mode : 'direct';
  }

  // ------------------------------------------------------------------------ //
  // Playback settings
  // ------------------------------------------------------------------------ //

  setSpeed(rate: number): void {
    if (!Number.isFinite(rate)) return;
    const speed = Math.round(Math.min(MAX_SPEED, Math.max(MIN_SPEED, rate)) * 1000) / 1000;
    if (speed === this.state.speed) return;
    this.set({ speed });
    this.applyPlaybackChange(true);
  }

  setTranspose(semitones: number): void {
    if (!Number.isFinite(semitones)) return;
    const transpose = Math.round(Math.min(MAX_TRANSPOSE, Math.max(MIN_TRANSPOSE, semitones)));
    if (transpose === this.state.transpose) return;
    this.set({ transpose });
    this.applyPlaybackChange(false);
  }

  setLoop(range: LoopRange | null): void {
    let loop: LoopRange | null = null;
    if (range && Number.isFinite(range.start) && Number.isFinite(range.end)) {
      let start = Math.max(0, Math.min(range.start, range.end));
      let end = Math.max(range.start, range.end);
      if (this.state.duration > 0) {
        start = Math.min(start, this.state.duration);
        end = Math.min(end, this.state.duration);
      }
      if (end > start) loop = { start, end };
    }
    if (sameLoop(loop, this.state.loop)) return;
    this.set({ loop });
    if (this.state.loopEnabled) this.applyPlaybackChange(false);
  }

  setLoopEnabled(on: boolean): void {
    if (on === this.state.loopEnabled) return;
    this.set({ loopEnabled: on });
    // Also without a range: looping on then means the whole song.
    this.applyPlaybackChange(false);
  }

  setSource(source: PlaybackSource): void {
    if (source !== 'mix' && source !== 'stems') return;
    if (source === this.state.source) return;
    this.set({ source });
    this.applyPlaybackChange(false);
  }

  setStem(stem: string, patch: Partial<StemMix>): void {
    const clean: Partial<StemMix> = {};
    if (patch.gain !== undefined && Number.isFinite(patch.gain)) clean.gain = clampGain(patch.gain);
    if (patch.muted !== undefined) clean.muted = !!patch.muted;
    if (patch.solo !== undefined) clean.solo = !!patch.solo;
    if (stem === 'mix') {
      this.set({ mixChannel: { ...this.state.mixChannel, ...clean } });
    } else {
      const cur = this.state.stems[stem] ?? DEFAULT_STEM_MIX;
      this.set({ stems: { ...this.state.stems, [stem]: { ...cur, ...clean } } });
    }
    this.applyMix();
  }

  setMasterGain(gain: number): void {
    if (!Number.isFinite(gain)) return;
    this.set({ masterGain: Math.min(MAX_GAIN, Math.max(0, gain)) });
    this.applyMix();
  }

  setBeatGrid(beats: number[], downbeats: number[]): void {
    this.beats = cleanTimes(beats ?? []);
    this.downbeats = cleanTimes(downbeats ?? []);
    this.refreshEvents(false);
  }

  setGuideNotes(notes: GuideNote[]): void {
    this.guideTrack = makeGuideTrack(notes ?? []);
    this.refreshEvents(true);
  }

  setMetronome(patch: Partial<MetronomeSettings>): void {
    const cur = this.state.metronome;
    const next: MetronomeSettings = {
      enabled: patch.enabled !== undefined ? !!patch.enabled : cur.enabled,
      volume: patch.volume !== undefined ? clamp01(patch.volume) : cur.volume,
      countInBars: patch.countInBars !== undefined ? clampInt(patch.countInBars, 0, 8) : cur.countInBars,
    };
    if (next.enabled === cur.enabled && next.volume === cur.volume && next.countInBars === cur.countInBars) return;
    this.set({ metronome: next });
    this.applyMix();
    if (next.enabled !== cur.enabled) this.refreshEvents(false);
  }

  setGuide(patch: Partial<GuideSettings>): void {
    const cur = this.state.guide;
    const next: GuideSettings = {
      enabled: patch.enabled !== undefined ? !!patch.enabled : cur.enabled,
      volume: patch.volume !== undefined ? clamp01(patch.volume) : cur.volume,
    };
    if (next.enabled === cur.enabled && next.volume === cur.volume) return;
    this.set({ guide: next });
    this.applyMix();
    if (next.enabled !== cur.enabled) this.refreshEvents(true);
  }

  /**
   * Re-time playback after speed, transpose, loop or source changed. Commits a
   * segment at the earliest context time the new path can be audible and
   * re-schedules from there; the clock stays continuous.
   */
  private applyPlaybackChange(tempoChanged: boolean): void {
    const ctx = this.ctx;
    // A pending play() reads the latest settings when it starts.
    if (!ctx || !this.state.playing || this.playPending()) return;
    const now = ctx.currentTime;
    const pending = this.timeline.last();
    if (this.state.countingIn || (pending.playing && pending.ctx > now + LOOKAHEAD)) {
      if (tempoChanged) {
        this.restartPlayback(pending.song);
        return;
      }
    }
    const source = this.effectiveSource();
    const want = this.desiredMode(source);
    if (want === 'stretch' && !this.stretchFor(source)?.ready) {
      const op = this.opSeq;
      void this.ensureStretch(source).then(() => {
        if (op === this.opSeq && this.state.playing) this.applyPlaybackChange(tempoChanged);
      });
      return;
    }
    const mode = this.currentPlayMode(source);
    let at = this.quantize(now + this.leadFor(mode, source));
    // During a count-in the song has not started: change the pending start instead.
    if (pending.playing && pending.ctx > at) at = pending.ctx;
    const pos = this.timeline.songAt(at);
    const next = this.playSegment(at, pos, mode);
    const cur = this.timeline.at(at);
    if (
      cur.playing &&
      cur.mode === next.mode &&
      cur.rate === next.rate &&
      cur.semitones === next.semitones &&
      cur.source === next.source &&
      cur.tracks === next.tracks &&
      sameLoop(cur.loop, next.loop) &&
      this.stretchGroups.every((g) => !g.retired)
    ) {
      return;
    }
    this.timeline.commit(next);
    this.replan(at, true);
  }

  /** A stem finished decoding: when the stems source is selected and playing, bring it in. */
  private onStemsChanged(): void {
    if (this.state.source === 'stems' && this.state.playing) this.applyPlaybackChange(false);
  }

  // ------------------------------------------------------------------------ //
  // Rendering: cut + re-plan
  // ------------------------------------------------------------------------ //

  /**
   * Drop everything scheduled from `from` on and schedule the plan again from there.
   * `continuous`: the song position does not jump at `from` (speed, transpose, loop
   * or source change), so a guide note sounding there carries on (re-timed, maybe
   * re-pitched) instead of being released and attacked again.
   */
  private replan(from: number, continuous = false): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const t = Math.max(from, ctx.currentTime);
    for (const v of this.directVoices) v.cut(t);
    const carry = continuous ? this.guideVoices.filter((g) => g.note >= 0 && g.soundingAt(t)) : [];
    for (const g of this.guideVoices) if (!carry.includes(g)) g.cut(t);
    this.cutClicks(this.clicks, t);
    this.plannedUntil = Math.min(this.plannedUntil, t);
    this.voiceCoveredUntil = Math.min(this.voiceCoveredUntil, t);
    this.lastCut = t;
    this.planStretch(t);
    this.guideCarry = carry;
    try {
      this.fill();
    } finally {
      // Carried notes the new plan does not continue end here.
      for (const g of this.guideCarry) g.cut(t);
      this.guideCarry = [];
    }
  }

  /** Schedule the stretch groups' processors and fades for the plan from `from` on. */
  private planStretch(from: number): void {
    const segs = this.timeline.segments;
    for (const group of this.stretchGroups) {
      if (!group.ready) continue;
      let on = group.cut(from);
      let i = this.timeline.indexAt(from);
      let b = from;
      for (;;) {
        const seg = segs[i];
        const want = !group.retired && seg.playing && seg.mode === 'stretch' && seg.source === group.source;
        if (want) {
          // NB: the processor keeps at most one pending entry (see StretchGroup.send),
          // so the end of the song is not scheduled ahead: the scheduler tick stops
          // playback there and re-plans, which switches the processor off.
          group.startAt(b, {
            input: this.timeline.songAt(b),
            rate: seg.rate,
            semitones: seg.semitones,
            loop: activeLoop({ ...seg, ctx: b, song: this.timeline.songAt(b) }),
          });
          on = true;
        } else if (on) {
          group.stopAt(b, true);
          on = false;
        }
        if (i + 1 >= segs.length) break;
        i++;
        b = segs[i].ctx;
      }
    }
  }

  /** Lookahead scheduling: voices, clicks and guide notes up to now + LOOKAHEAD. */
  private fill(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const now = ctx.currentTime;
    const horizon = now + LOOKAHEAD;
    const from = this.plannedUntil;
    const scanFrom = Math.min(from, this.voiceCoveredUntil);
    if (horizon <= scanFrom) return;
    const s = this.state;
    for (const p of this.timeline.pieces(scanFrom, horizon)) {
      const seg = p.seg;
      if (!seg.playing) continue;
      if ((seg.mode === 'direct' || seg.mode === 'varispeed') && p.ctx1 > this.voiceCoveredUntil) {
        this.startVoice(seg, p, Math.max(p.ctx0, this.voiceCoveredUntil));
        this.voiceCoveredUntil = p.ctx1;
      }
      const w0 = Math.max(p.ctx0, from);
      const w1 = Math.min(p.ctx1, horizon);
      if (w1 <= w0) continue;
      if (s.metronome.enabled && this.beats.length) {
        for (const c of clicksInPiece(p, w0, w1, this.beats, this.downbeats)) this.scheduleClick(c, this.clicks);
      }
      if (s.guide.enabled && this.guideTrack.notes.length) {
        const retrigger = w0 === this.lastCut || w0 === p.ctx0;
        for (const n of guideInPiece(p, w0, w1, this.guideTrack, retrigger)) {
          this.startGuide(n.start, n.end, n.midi + seg.semitones, n.note);
        }
      }
    }
    this.plannedUntil = Math.max(from, horizon);
    this.voiceCoveredUntil = Math.max(this.voiceCoveredUntil, horizon);
  }

  private startVoice(seg: PlanSegment, p: Piece, t0: number): void {
    const ctx = this.ctx!;
    const tracks = this.groupTracks(seg.source);
    if (!tracks.length || t0 >= p.ctx1) return;
    let start = t0;
    const earliest = ctx.currentTime + 0.002;
    if (start < earliest) start = earliest; // late (main thread stalled): join in sync
    if (start >= p.ctx1) return;
    const offset = p.song0 + (start - p.ctx0) * p.rate;
    const end = p.endReason === 'end' ? p.ctx1 + 0.05 : p.ctx1;
    // Fade in only after a discontinuity; a voice continuing a piece of the same
    // song position (e.g. after a speed change) crossfades with the old one.
    const voice = new DirectVoice(ctx, tracks, start, end, offset, seg.mode === 'varispeed' ? seg.rate : 1, true);
    this.directVoices.push(voice);
  }

  private scheduleClick(c: ClickEvent, list: ScheduledClick[]): void {
    const ctx = this.ctx;
    if (!ctx || !this.clickBuffers || !this.metronomeBus) return;
    if (c.time < ctx.currentTime) return; // too late: skip rather than play off the beat
    const node = ctx.createBufferSource();
    node.buffer = c.accent ? this.clickBuffers.accent : this.clickBuffers.normal;
    node.connect(this.metronomeBus);
    node.start(c.time);
    const entry = { node, time: c.time };
    node.onended = () => {
      node.disconnect();
      const i = list.indexOf(entry);
      if (i >= 0) list.splice(i, 1);
    };
    list.push(entry);
  }

  private cutClicks(list: ScheduledClick[], t: number): void {
    for (let i = list.length - 1; i >= 0; i--) {
      const c = list[i];
      if (c.time >= t) {
        try {
          c.node.stop();
        } catch {
          /* not started */
        }
        c.node.disconnect();
        list.splice(i, 1);
      }
    }
  }

  private startGuide(start: number, end: number, midi: number, note: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.guideBus) return;
    if (start === this.lastCut) {
      // The same note continues through a continuous re-plan: move its end (and pitch).
      const i = this.guideCarry.findIndex((g) => g.note === note);
      if (i >= 0) {
        this.guideCarry.splice(i, 1)[0].retime(start, end, midi);
        return;
      }
    }
    const s = Math.max(start, ctx.currentTime + 0.002);
    if (end - s < 0.02) return;
    this.guideVoices.push(new GuideVoice(ctx, this.guideBus, midi, s, end, note));
  }

  private cancelCountIn(): void {
    this.cutClicks(this.countInClicks, -Infinity);
    this.countInEnd = -Infinity;
  }

  /**
   * Metronome / guide / beat-grid changes: re-plan the events (not the audio)
   * shortly ahead. Everything not yet started is dropped and planned again.
   * Guide notes already sounding are cut and re-triggered only when the guide
   * itself changed (`guide`); a metronome or beat-grid change leaves them alone.
   */
  private refreshEvents(guide: boolean): void {
    const ctx = this.ctx;
    if (!ctx || !this.state.playing) return;
    const t = ctx.currentTime + 0.03;
    for (const g of this.guideVoices) if (guide || g.start >= t) g.cut(t);
    this.cutClicks(this.clicks, t);
    this.plannedUntil = Math.min(this.plannedUntil, t);
    if (guide) this.lastCut = t;
    this.fill();
  }

  private stopAllAudio(): void {
    for (const v of this.directVoices) v.dispose();
    for (const g of this.guideVoices) g.dispose();
    this.cutClicks(this.clicks, -Infinity);
    this.cancelCountIn();
    this.directVoices = [];
    this.guideVoices = [];
    for (const g of this.stretchGroups) if (g.ready) g.silence();
    this.plannedUntil = 0;
    this.voiceCoveredUntil = 0;
  }

  // ------------------------------------------------------------------------ //
  // Scheduler tick
  // ------------------------------------------------------------------------ //

  private tick(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const a = this.audibleNow();
    if (this.state.countingIn && a >= this.countInEnd) this.set({ countingIn: false });
    if (this.state.playing) {
      this.checkEnd(a);
      this.fill();
    }
    // Housekeeping.
    const now = ctx.currentTime;
    this.directVoices = this.directVoices.filter((v) => {
      if (!v.finishedBy(now)) return true;
      v.dispose();
      return false;
    });
    this.guideVoices = this.guideVoices.filter((g) => {
      if (!g.finishedBy(now)) return true;
      g.dispose();
      return false;
    });
    this.timeline.prune(a - 1);
    for (const g of this.stretchGroups) g.prune(now - 1);
    // A replaced stretch group goes once it has faded out (frees its copy of the audio).
    const retiring = this.stretchGroups.filter((g) => g.retired && !g.activeFrom(now - STRETCH_FADE_S));
    if (retiring.length) {
      for (const g of retiring) g.dispose();
      this.stretchGroups = this.stretchGroups.filter((g) => !retiring.includes(g));
    }
    // Retired stretch groups each hold a full copy of the audio: keep ticking until they are gone.
    const idle = !this.state.playing && this.directVoices.length === 0 && this.guideVoices.length === 0;
    if (idle && !this.stretchGroups.some((g) => g.retired)) this.ticker.stop();
  }

  /** End of song: stop when the audible position reaches the end. */
  private checkEnd(audible: number): void {
    const endAt = this.timeline.endCtx(audible);
    if (!(audible >= endAt)) return;
    const dur = this.state.duration;
    this.opSeq++;
    this.timeline.commit(this.holdSegment(endAt, dur));
    this.replan(this.ctx!.currentTime);
    this.cancelCountIn();
    this.set({ playing: false, countingIn: false });
  }

  // ------------------------------------------------------------------------ //
  // Metering
  // ------------------------------------------------------------------------ //

  getMasterMeter(): MeterReading {
    return this.masterMeter?.read() ?? SILENT_METER;
  }

  getStemMeter(stem: string): MeterReading {
    return this.tracks.get(stem)?.meter.read() ?? SILENT_METER;
  }
}

export function createEngine(): AudioEngine {
  return new WebAudioEngine();
}

/** The app-wide engine instance. */
export const engine: AudioEngine = createEngine();

// Transport commands (Space, Home/End, ←/→, L, …) go into the shell's command
// registry. Deferred so that every module has finished evaluating first (the
// registry may import modules that import this one). Idempotent.
queueMicrotask(() => registerTransportCommands(engine));
