/**
 * A minimal, deterministic stand-in for Web Audio, for unit tests of the
 * engine's scheduling logic under happy-dom (which has no Web Audio). Nodes
 * accept the calls the engine makes and record what was scheduled; time only
 * moves when a test sets `ctx.currentTime`. Not imported by the app.
 *
 * `FakeStretchNode` mimics the signalsmith-stretch 1.3.2 node, including the
 * exact rules its processor applies to `schedule()` (see processorScheduleRules
 * below), so StretchGroup's mirror of the time map can be checked against them.
 */

type AnyNode = FakeNode;

export class FakeParam {
  value: number;
  readonly events: Array<{ type: string; value?: number; time: number }> = [];
  constructor(value = 0) {
    this.value = value;
  }
  setValueAtTime(value: number, time: number) {
    this.events.push({ type: 'set', value, time });
    return this;
  }
  linearRampToValueAtTime(value: number, time: number) {
    this.events.push({ type: 'ramp', value, time });
    return this;
  }
  setTargetAtTime(value: number, time: number) {
    this.events.push({ type: 'target', value, time });
    this.value = value;
    return this;
  }
  cancelScheduledValues(time: number) {
    this.events.push({ type: 'cancel', time });
    return this;
  }
  cancelAndHoldAtTime(time: number) {
    this.events.push({ type: 'hold', time });
    return this;
  }
}

export class FakeNode {
  readonly outputs = new Set<AnyNode | FakeParam>();
  channelCount = 2;
  channelCountMode = 'max';
  channelInterpretation = 'speakers';
  disconnected = 0;
  constructor(readonly ctx: FakeAudioContext) {
    ctx.created.push(this);
  }
  connect<T extends AnyNode | FakeParam>(dest: T): T {
    this.outputs.add(dest);
    return dest;
  }
  disconnect(dest?: AnyNode | FakeParam) {
    if (dest) this.outputs.delete(dest);
    else this.outputs.clear();
    this.disconnected++;
  }
}

class FakeScheduledSource extends FakeNode {
  startedAt: number | null = null;
  stoppedAt: number | null = null;
  onended: (() => void) | null = null;
  start(when = 0) {
    if (this.startedAt !== null) throw new DOMException('already started', 'InvalidStateError');
    this.startedAt = when;
  }
  stop(when = 0) {
    if (this.startedAt === null) throw new DOMException('not started', 'InvalidStateError');
    this.stoppedAt = when;
  }
}

export class FakeBufferSource extends FakeScheduledSource {
  buffer: FakeAudioBuffer | null = null;
  readonly playbackRate = new FakeParam(1);
  offset = 0;
  override start(when = 0, offset = 0) {
    super.start(when);
    this.offset = offset;
  }
}

export class FakeOscillator extends FakeScheduledSource {
  type = 'sine';
  readonly frequency = new FakeParam(440);
}

export class FakeConstantSource extends FakeScheduledSource {
  readonly offset = new FakeParam(1);
}

export class FakeGain extends FakeNode {
  readonly gain = new FakeParam(1);
}

export class FakeAnalyser extends FakeNode {
  fftSize = 2048;
  smoothingTimeConstant = 0.8;
  getFloatTimeDomainData(arr: Float32Array) {
    arr.fill(0);
  }
}

export class FakeBiquad extends FakeNode {
  type = 'lowpass';
  readonly frequency = new FakeParam(350);
  readonly Q = new FakeParam(1);
}

export class FakeAudioBuffer {
  readonly duration: number;
  private data: Float32Array[] | null = null;
  constructor(
    readonly numberOfChannels: number,
    readonly length: number,
    readonly sampleRate: number,
  ) {
    this.duration = length / sampleRate;
  }
  getChannelData(c: number): Float32Array {
    this.data ??= Array.from({ length: this.numberOfChannels }, () => new Float32Array(this.length));
    return this.data[c];
  }
}

export class FakeAudioContext {
  currentTime = 0;
  readonly sampleRate: number;
  state = 'running';
  baseLatency = 0;
  outputLatency = 0.02;
  readonly created: FakeNode[] = [];
  readonly destination: FakeNode;

  constructor(opts: { sampleRate?: number } = {}) {
    this.sampleRate = opts.sampleRate ?? FakeAudioContext.defaultSampleRate;
    this.destination = new FakeNode(this);
    FakeAudioContext.instances.push(this);
  }

  /** Low by default: the stretch path copies whole songs per channel. */
  static defaultSampleRate = 8000;
  static instances: FakeAudioContext[] = [];

  async resume() {
    this.state = 'running';
  }
  createGain() {
    return new FakeGain(this);
  }
  createConstantSource() {
    return new FakeConstantSource(this);
  }
  createBufferSource() {
    return new FakeBufferSource(this);
  }
  createOscillator() {
    return new FakeOscillator(this);
  }
  createBiquadFilter() {
    return new FakeBiquad(this);
  }
  createAnalyser() {
    return new FakeAnalyser(this);
  }
  createChannelSplitter(n = 6) {
    const node = new FakeNode(this);
    node.channelCount = n;
    return node;
  }
  createChannelMerger(n = 6) {
    const node = new FakeNode(this);
    node.channelCount = n;
    return node;
  }
  createBuffer(channels: number, length: number, sampleRate: number) {
    return new FakeAudioBuffer(channels, length, sampleRate);
  }
  /** "Decodes" bytes made by fakeAudioBytes(): a silent stereo buffer of that duration. */
  async decodeAudioData(data: ArrayBuffer): Promise<FakeAudioBuffer> {
    if (data.byteLength < 8) throw new DOMException('Unable to decode audio data', 'EncodingError');
    const seconds = new Float64Array(data, 0, 1)[0];
    return new FakeAudioBuffer(2, Math.round(seconds * this.sampleRate), this.sampleRate);
  }

  nodesOf<T extends FakeNode>(ctor: new (...args: never[]) => T): T[] {
    return this.created.filter((n): n is T => n instanceof ctor);
  }
}

/** Bytes that FakeAudioContext.decodeAudioData turns into `seconds` of silence. */
export function fakeAudioBytes(seconds: number): ArrayBuffer {
  const buf = new ArrayBuffer(8);
  new Float64Array(buf)[0] = seconds;
  return buf;
}

// --------------------------------------------------------------------------- //
// signalsmith-stretch stand-in
// --------------------------------------------------------------------------- //

export interface ProcessorSegment {
  active: boolean;
  input: number;
  output: number;
  rate: number;
  semitones: number;
  loopStart: number;
  loopEnd: number;
}

/**
 * The time-map rules of the signalsmith-stretch 1.3.2 processor's `schedule`
 * (copied from its worklet code, without the unrelated fields): pop every
 * entry at or after `outputTime` (default: now), append the new entry (its
 * `output` defaults to outputTime; a missing `input` continues the previous
 * entry), then drop entries superseded by `outputTime`.
 */
export function processorScheduleRules(map: ProcessorSegment[], objIn: Record<string, unknown>, now: number): void {
  const outputTime = 'outputTime' in objIn ? (objIn.outputTime as number) : now;
  let latest = map[map.length - 1];
  while (map.length && map[map.length - 1].output >= outputTime) latest = map.pop()!;
  const obj: Omit<ProcessorSegment, 'input'> & { input: number | null } = { ...latest, input: null, output: outputTime };
  Object.assign(obj, objIn);
  if (obj.input === null) {
    const rate = latest.active ? latest.rate : 0;
    obj.input = latest.input + (obj.output - latest.output) * rate;
  }
  map.push(obj as ProcessorSegment);
  while (map.length > 1 && map[1].output <= outputTime) map.shift();
}

/** What the processor plays at context time t per its map: null when inactive. */
export function processorInputAt(map: ProcessorSegment[], t: number): number | null {
  let seg = map[0];
  for (const s of map) if (s.output <= t) seg = s;
  if (!seg.active) return null;
  let input = seg.input + (t - seg.output) * seg.rate;
  const len = seg.loopEnd - seg.loopStart;
  if (len > 0 && input >= seg.loopEnd) input = seg.loopStart + ((input - seg.loopEnd) % len);
  return input;
}

export class FakeStretchNode extends FakeNode {
  inputTime = 0;
  onprocessorerror: ((ev: Event) => void) | null = null;
  readonly scheduled: Array<Record<string, unknown>> = [];
  readonly map: ProcessorSegment[] = [{ active: false, input: 0, output: 0, rate: 1, semitones: 0, loopStart: 0, loopEnd: 0 }];
  buffers: Float32Array[][] = [];
  dropped = 0;
  latencySeconds = 0.15;

  async configure() {}
  async setUpdateInterval() {}
  async latency() {
    return this.latencySeconds;
  }
  async addBuffers(buffers: Float32Array[]) {
    this.buffers.push(buffers);
    return buffers[0].length / this.ctx.sampleRate;
  }
  async dropBuffers() {
    this.buffers = [];
    this.dropped++;
    return { start: 0, end: 0 };
  }
  async schedule(objIn: Record<string, unknown>) {
    this.scheduled.push(objIn);
    processorScheduleRules(this.map, objIn, this.ctx.currentTime);
    return objIn;
  }
}

/**
 * A fake `signalsmith-stretch` default export. Tests can make node creation
 * fail (`failNext`) or wait (`hold()` returns a release function).
 */
export function createFakeStretchFactory() {
  const nodes: FakeStretchNode[] = [];
  let failNext = 0;
  let gate: Promise<void> | null = null;
  const factory = async (ctx: unknown) => {
    if (gate) await gate;
    if (failNext > 0) {
      failNext--;
      throw new Error('AudioWorklet unavailable');
    }
    const node = new FakeStretchNode(ctx as FakeAudioContext);
    nodes.push(node);
    return node;
  };
  return {
    factory,
    nodes,
    failNext(n = 1) {
      failNext = n;
    },
    hold(): () => void {
      let release!: () => void;
      gate = new Promise<void>((r) => (release = r));
      return () => {
        gate = null;
        release();
      };
    },
  };
}
