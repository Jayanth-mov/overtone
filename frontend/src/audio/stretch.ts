/**
 * Time-stretch / pitch-shift path built on Signalsmith Stretch (MIT, WASM in an
 * AudioWorklet).
 *
 * One StretchGroup serves one playback source: the mix (2 channels) or ALL the
 * stems together in a single multichannel node (2 channels per stem). Sharing
 * one node keeps the stems sample-aligned by construction (one time map, one
 * STFT frame grid) and lets the stretcher keep their phase relationships
 * coherent, so the stretched stems still sum to the stretched mix. It is also
 * cheaper than one node per stem (measured: 12 channels ≈ 7 % of one M4 core at
 * 0.75×, six stereo nodes ≈ 8.6 %).
 *
 * The node reads from its own copy of the decoded PCM (uploaded in chunks with
 * transferable copies). Its processor compensates for its own latency, so an
 * entry scheduled at context time T with input X makes input X audible at T,
 * provided the entry is scheduled at least `latency` seconds ahead.
 */
import type { StretchFactory, StretchNode, StretchScheduleOptions } from 'signalsmith-stretch';
import { FadeParam } from './fade';
import type { LoopRange, PlaybackSource } from './types';

let factoryPromise: Promise<StretchFactory> | null = null;

/** Lazy-load the stretcher (≈110 kB of WASM) the first time it is needed. */
export function loadStretchFactory(): Promise<StretchFactory> {
  factoryPromise ??= import('signalsmith-stretch').then((m) => m.default).catch((err: unknown) => {
    factoryPromise = null;
    throw err;
  });
  return factoryPromise;
}

/**
 * Processor configuration, identical for every group so the mix and the stems
 * have the same latency and transient timing (switching sources lines up):
 * 120 ms blocks, 30 ms hop (the library's default quality), with the FFT work
 * spread across the hop instead of landing in one render quantum (without it
 * 12 channels cost ~2 ms in a single 2.7 ms quantum every 30 ms).
 */
const STRETCH_CONFIG = { blockMs: 120, intervalMs: 30, splitComputation: true } as const;
/** Seconds of audio per upload message. */
const UPLOAD_CHUNK_S = 8;
/** Gain ramp for fading the stretched signal in and out (s). */
export const STRETCH_FADE_S = 0.02;

export interface StretchTrack {
  name: string;
  buffer: AudioBuffer;
  /** Where this track's stereo output goes (its channel strip input). */
  destination: AudioNode;
}

export interface StretchParams {
  input: number;
  rate: number;
  semitones: number;
  /** Loop in force for this entry (already resolved by the timeline), or null. */
  loop: LoopRange | null;
}

interface MapEntry extends StretchParams {
  t: number;
  active: boolean;
}

function continuation(e: MapEntry, t: number): number {
  if (!e.active) return e.input;
  let pos = e.input + Math.max(0, t - e.t) * e.rate;
  const l = e.loop;
  if (l && l.end > l.start && pos >= l.end) pos = l.start + ((pos - l.end) % (l.end - l.start));
  return pos;
}

export class StretchGroup {
  readonly channels: number;
  readonly key: string;
  /** Combined input + output latency of the processor (s), known once prepared. */
  latency = 0.15;
  /** Set when this group has been replaced (stems added) and only fades out. */
  retired = false;
  ready = false;
  error: string | null = null;

  private node: StretchNode | null = null;
  private readonly fade: GainNode;
  private readonly fadeGain: FadeParam;
  private extra: AudioNode[] = [];
  private map: MapEntry[] = [{ t: 0, active: false, input: 0, rate: 1, semitones: 0, loop: null }];
  private disposed = false;
  private preparing: Promise<void> | null = null;

  constructor(
    private readonly ctx: AudioContext,
    readonly source: PlaybackSource,
    private readonly tracks: StretchTrack[],
    /** Called if the processor fails while running (it then outputs silence). */
    private readonly onFailure?: (group: StretchGroup, message: string) => void,
  ) {
    this.channels = Math.max(2, tracks.length * 2);
    this.key = StretchGroup.keyFor(source, tracks.map((t) => t.name));
    this.fade = ctx.createGain();
    this.fade.channelCount = this.channels;
    this.fade.channelCountMode = 'explicit';
    this.fade.channelInterpretation = 'discrete';
    this.fadeGain = new FadeParam(this.fade.gain, () => ctx.currentTime, 0);
  }

  static keyFor(source: PlaybackSource, names: readonly string[]): string {
    return `${source}:${names.join(',')}`;
  }

  get trackNames(): string[] {
    return this.tracks.map((t) => t.name);
  }

  /** Create the node, upload the audio and wire the outputs. Idempotent. */
  prepare(): Promise<void> {
    this.preparing ??= this.doPrepare().catch((err: unknown) => {
      this.error = err instanceof Error ? err.message : String(err);
      this.dispose();
      throw err;
    });
    return this.preparing;
  }

  private async doPrepare(): Promise<void> {
    const factory = await loadStretchFactory();
    if (this.disposed) throw new Error('cancelled');
    const node = await factory(this.ctx, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [this.channels],
    });
    if (this.disposed) {
      // Disposed while the node was being created: dispose() could not see it.
      releaseNode(node);
      throw new Error('cancelled');
    }
    this.node = node;
    node.onprocessorerror = (ev: Event) => {
      const message = (ev as ErrorEvent).message || 'the time-stretch processor stopped';
      console.error('[audio] stretch processor error', message);
      this.error = message;
      this.ready = false;
      this.onFailure?.(this, message);
    };
    if (this.disposed) throw new Error('cancelled');
    await node.configure({ ...STRETCH_CONFIG });
    // The processor reports its position every 100 ms by default; we keep our own clock.
    await node.setUpdateInterval(1);
    await this.upload(node);
    if (this.disposed) throw new Error('cancelled');
    this.latency = await node.latency();
    this.wire(node);
    this.ready = true;
  }

  /**
   * Copy the decoded audio into one array per output channel and hand it to
   * the processor in a single transfer. It must be ONE buffer: signalsmith-stretch
   * 1.3.2 mis-tracks positions when reading across several appended buffers and
   * its processor throws ("offset is out of bounds"). The copy runs in chunks,
   * yielding between them, so the UI stays responsive for long songs.
   */
  private async upload(node: StretchNode): Promise<void> {
    const sr = this.ctx.sampleRate;
    const length = Math.max(...this.tracks.map((t) => t.buffer.length));
    const chunk = Math.max(1, Math.round(UPLOAD_CHUNK_S * sr));
    const arrays: Float32Array[] = [];
    const sources: Float32Array[] = [];
    for (const t of this.tracks) {
      const b = t.buffer;
      for (let c = 0; c < 2; c++) {
        arrays.push(new Float32Array(length));
        sources.push(b.getChannelData(Math.min(c, b.numberOfChannels - 1)));
      }
    }
    for (let start = 0; start < length; start += chunk) {
      if (this.disposed) throw new Error('cancelled');
      const end = Math.min(length, start + chunk);
      for (let i = 0; i < arrays.length; i++) {
        const src = sources[i];
        if (start < src.length) arrays[i].set(src.subarray(start, Math.min(end, src.length)), start);
      }
      await new Promise((r) => setTimeout(r, 0));
    }
    if (this.disposed) throw new Error('cancelled');
    // Transfer instead of cloning: the main thread no longer needs these copies.
    await node.addBuffers(
      arrays,
      arrays.map((a) => a.buffer as ArrayBuffer),
    );
  }

  private wire(node: StretchNode): void {
    node.connect(this.fade);
    if (this.tracks.length === 1) {
      this.fade.connect(this.tracks[0].destination);
      return;
    }
    const splitter = this.ctx.createChannelSplitter(this.channels);
    this.fade.connect(splitter);
    this.extra.push(splitter);
    this.tracks.forEach((t, i) => {
      const merger = this.ctx.createChannelMerger(2);
      splitter.connect(merger, 2 * i, 0);
      splitter.connect(merger, 2 * i + 1, 1);
      merger.connect(t.destination);
      this.extra.push(merger);
    });
  }

  private entryAt(t: number): MapEntry {
    let e = this.map[0];
    for (const m of this.map) {
      if (m.t <= t) e = m;
      else break;
    }
    return e;
  }

  /**
   * Add an entry to the processor's time map.
   *
   * signalsmith-stretch 1.3.2 semantics (see its `schedule`): the processor
   * first drops every entry at or after `outputTime` (default: its current
   * time), appends the new one, then advances its map to `outputTime`. Passing
   * a future `outputTime` would therefore delete the entry that is playing
   * now, so we never pass it: each call replaces all *pending* entries, and at
   * most one future entry exists. The mirror below follows the same rule.
   */
  private send(entry: MapEntry): void {
    const now = this.ctx.currentTime;
    if (entry.t < now) entry = { ...entry, t: now };
    while (this.map.length > 1 && this.map[this.map.length - 1].t >= now) this.map.pop();
    this.map.push(entry);
    if (!this.node) return;
    const loop = entry.active ? entry.loop : null;
    const msg: StretchScheduleOptions = {
      output: entry.t,
      active: entry.active,
      input: entry.input,
      rate: entry.rate,
      semitones: entry.semitones,
      formantCompensation: entry.semitones !== 0,
      loopStart: loop ? loop.start : 0,
      loopEnd: loop ? loop.end : 0,
    };
    void this.node.schedule(msg).catch(() => {});
  }

  /** True if the processor is (scheduled to be) running at context time t. */
  isOnAt(t: number): boolean {
    return this.entryAt(t).active;
  }

  /** True if the processor runs at any time from t on (now or scheduled later). */
  activeFrom(t: number): boolean {
    return this.entryAt(t).active || this.map.some((m) => m.t > t && m.active);
  }

  /** Input position the processor plays at context time t (per our mirror of its time map). */
  inputAt(t: number): number {
    return continuation(this.entryAt(t), t);
  }

  /**
   * Discard everything scheduled from `from` on, keeping what plays before it.
   * Returns whether the group is audible at `from`.
   */
  cut(from: number): boolean {
    const e = this.entryAt(from);
    if (this.map[this.map.length - 1] !== e) {
      // A pending entry exists after `from`: restate the current one so the processor drops it.
      this.send({ ...e, t: Math.max(from, e.t), input: continuation(e, Math.max(from, e.t)) });
    }
    this.fadeGain.cancelFrom(from);
    return e.active && this.fadeGain.valueAt(from) > 0;
  }

  /** Play from context time t with the given parameters, fading in unless already fully audible. */
  startAt(t: number, p: StretchParams): void {
    this.send({ t, active: true, ...p });
    if (this.fadeGain.valueAt(t) < 1) this.fadeGain.rampTo(t, 1, STRETCH_FADE_S);
  }

  /** Fade out from t (or cut at t when `fade` is false) and deactivate the processor afterwards. */
  stopAt(t: number, fade: boolean): void {
    const off = fade ? t + STRETCH_FADE_S : t;
    this.fadeGain.rampTo(t, 0, fade ? STRETCH_FADE_S : 0);
    const e = this.entryAt(off);
    this.send({ ...e, t: off, active: false, input: continuation(e, off) });
  }

  /** Stop processing right away (no fade); used when nothing is playing. */
  silence(): void {
    const now = this.ctx.currentTime;
    this.fadeGain.rampTo(now, 0, 0);
    this.send({ t: now, active: false, input: 0, rate: 1, semitones: 0, loop: null });
  }

  /** Housekeeping: forget map entries and gain ramps older than t. */
  prune(t: number): void {
    const i = this.map.findIndex((m) => m.t > t);
    const keep = i === -1 ? this.map.length - 1 : i - 1;
    if (keep > 0) this.map.splice(0, keep);
    this.fadeGain.prune(t);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ready = false;
    try {
      this.fade.disconnect();
      for (const n of this.extra) n.disconnect();
    } catch {
      /* already disconnected */
    }
    if (this.node) releaseNode(this.node);
    this.node = null;
    this.extra = [];
  }
}

/** Stop a processor node and release the worklet's copy of the audio right away. */
function releaseNode(node: StretchNode): void {
  node.onprocessorerror = null;
  try {
    node.disconnect();
  } catch {
    /* already disconnected */
  }
  void node.schedule({ active: false }).catch(() => {});
  void node.dropBuffers().catch(() => {});
}
