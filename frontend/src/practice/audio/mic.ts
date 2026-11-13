/**
 * Microphone input for practice mode.
 *
 * Opens the selected input with the browser's echo cancellation, noise
 * suppression and automatic gain control turned OFF (they are tuned for speech
 * and wreck pitch and level), and records it through the engine's AudioContext
 * so microphone frames and playback share one clock:
 *
 *   MediaStreamSource ─┬─> AnalyserNode (chroma for guitar, fftSize 16384)
 *                      └─> capture worklet ─> gain 0 ─> destination
 *
 * The zero-gain sink keeps the worklet pulled by the graph without making the
 * microphone audible.
 */
import { CAPTURE_PROCESSOR_NAME, loadCaptureWorklet } from './captureWorklet';

export interface MicDevice {
  deviceId: string;
  label: string;
  groupId: string;
}

export type MicStatus = 'closed' | 'opening' | 'open' | 'error';

export type BlockListener = (samples: Float32Array, startFrame: number) => void;

export interface MicLevel {
  /** Peak with hold and decay, dBFS. */
  peakDb: number;
  /** Short-term RMS, dBFS. */
  rmsDb: number;
  /** A sample reached full scale in the last second. */
  clip: boolean;
}

export const ANALYSER_FFT_SIZE = 16384;
const BLOCK_SIZE = 1024;

export class MicInput {
  status: MicStatus = 'closed';
  error: string | null = null;
  context: AudioContext | null = null;
  stream: MediaStream | null = null;
  analyser: AnalyserNode | null = null;
  /** Device actually opened (from the track settings). */
  deviceId: string | null = null;
  label: string | null = null;
  /** Input latency reported by the browser (ms), when it reports one. */
  inputLatencyMs: number | null = null;
  /** True when the capture runs on the ScriptProcessor fallback (coarser timestamps). */
  degraded = false;

  private source: MediaStreamAudioSourceNode | null = null;
  private capture: AudioNode | null = null;
  private sink: GainNode | null = null;
  private blockListeners = new Set<BlockListener>();
  private stateListeners = new Set<() => void>();
  private peak = 0;
  private peakAt = 0;
  private rms = 0;
  private clipAt = -Infinity;
  private openToken = 0;

  /** Open (or switch to) a device and attach it to `ctx`. */
  async open(deviceId: string | null, ctx: AudioContext): Promise<void> {
    const token = ++this.openToken;
    this.setStatus('opening', null);
    this.releaseStream();
    let stream: MediaStream;
    try {
      stream = await getStream(deviceId);
    } catch (err) {
      if (token !== this.openToken) return;
      this.setStatus('error', describeMicError(err));
      throw err;
    }
    if (token !== this.openToken) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    this.stream = stream;
    const track = stream.getAudioTracks()[0];
    const settings = track?.getSettings() ?? {};
    this.deviceId = settings.deviceId ?? deviceId;
    this.label = track?.label || null;
    const lat = (settings as MediaTrackSettings & { latency?: number }).latency;
    this.inputLatencyMs = typeof lat === 'number' && lat > 0 && lat < 1 ? lat * 1000 : null;
    track?.addEventListener('ended', () => {
      if (this.stream === stream) this.setStatus('error', 'The microphone was disconnected.');
    });
    try {
      await this.attach(ctx);
    } catch (err) {
      if (token !== this.openToken) return;
      this.releaseStream();
      this.setStatus('error', `Could not record from the microphone: ${errorMessage(err)}`);
      throw err;
    }
    if (token !== this.openToken) return;
    this.setStatus('open', null);
  }

  /** (Re)build the recording graph on `ctx` using the open stream. */
  async attach(ctx: AudioContext): Promise<void> {
    if (!this.stream) throw new Error('no microphone stream');
    this.disconnectGraph();
    this.context = ctx;
    const source = ctx.createMediaStreamSource(this.stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = ANALYSER_FFT_SIZE;
    analyser.smoothingTimeConstant = 0;
    analyser.minDecibels = -120;
    analyser.maxDecibels = 0;
    source.connect(analyser);
    const sink = ctx.createGain();
    sink.gain.value = 0;
    sink.connect(ctx.destination);

    let capture: AudioNode;
    try {
      await loadCaptureWorklet(ctx);
      const node = new AudioWorkletNode(ctx, CAPTURE_PROCESSOR_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: { blockSize: BLOCK_SIZE },
      });
      node.port.onmessage = (e: MessageEvent<{ frame: number; samples: Float32Array }>) =>
        this.handleBlock(e.data.samples, e.data.frame);
      capture = node;
      this.degraded = false;
    } catch {
      // Fallback for contexts where worklets cannot load: timestamps derived
      // from playbackTime, accurate to about one buffer.
      const node = ctx.createScriptProcessor(BLOCK_SIZE, 1, 1);
      node.onaudioprocess = (e) => {
        const data = new Float32Array(e.inputBuffer.getChannelData(0));
        const start = Math.round((e.playbackTime - (2 * BLOCK_SIZE) / ctx.sampleRate) * ctx.sampleRate);
        this.handleBlock(data, start);
      };
      capture = node;
      this.degraded = true;
    }
    source.connect(capture);
    capture.connect(sink);
    this.source = source;
    this.analyser = analyser;
    this.capture = capture;
    this.sink = sink;
  }

  close(): void {
    this.openToken++;
    this.disconnectGraph();
    this.releaseStream();
    this.context = null;
    this.peak = 0;
    this.rms = 0;
    this.setStatus('closed', null);
  }

  /** Record a failure that happened before the device could be opened (e.g. no Web Audio). */
  reportError(message: string): void {
    this.openToken++;
    this.disconnectGraph();
    this.releaseStream();
    this.setStatus('error', message);
  }

  get isOpen(): boolean {
    return this.status === 'open' && !!this.stream;
  }

  onBlock(cb: BlockListener): () => void {
    this.blockListeners.add(cb);
    return () => this.blockListeners.delete(cb);
  }

  onState(cb: () => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  /** Current input level with peak hold (1.5 s) and decay (20 dB/s). */
  readLevel(now = performance.now()): MicLevel {
    const held = now - this.peakAt < 1500 ? this.peak : this.peak * 10 ** (-(now - this.peakAt - 1500) / 1000);
    return {
      peakDb: held > 0 ? 20 * Math.log10(held) : -Infinity,
      rmsDb: this.rms > 0 ? 20 * Math.log10(this.rms) : -Infinity,
      clip: now - this.clipAt < 1000,
    };
  }

  private handleBlock(samples: Float32Array, startFrame: number): void {
    let peak = 0;
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
      const v = samples[i];
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
      sum += v * v;
    }
    const now = performance.now();
    const rms = Math.sqrt(sum / Math.max(1, samples.length));
    this.rms = this.rms * 0.6 + rms * 0.4;
    const held = this.readLevel(now).peakDb;
    if (peak > 0 && 20 * Math.log10(peak) >= held - 0.01) {
      this.peak = peak;
      this.peakAt = now;
    }
    if (peak >= 0.99) this.clipAt = now;
    for (const cb of this.blockListeners) {
      try {
        cb(samples, startFrame);
      } catch (err) {
        console.error('practice: mic block listener failed', err);
      }
    }
  }

  private disconnectGraph(): void {
    try {
      if (this.capture instanceof AudioWorkletNode) {
        this.capture.port.postMessage('stop');
        this.capture.port.onmessage = null;
      } else if (this.capture && 'onaudioprocess' in this.capture) {
        (this.capture as ScriptProcessorNode).onaudioprocess = null;
      }
      this.source?.disconnect();
      this.capture?.disconnect();
      this.analyser?.disconnect();
      this.sink?.disconnect();
    } catch {
      /* nodes of a closed context */
    }
    this.source = null;
    this.capture = null;
    this.analyser = null;
    this.sink = null;
  }

  private releaseStream(): void {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  private setStatus(status: MicStatus, error: string | null): void {
    this.status = status;
    this.error = error;
    for (const cb of this.stateListeners) cb();
  }
}

async function getStream(deviceId: string | null): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new DOMException('This browser cannot record audio here.', 'NotSupportedError');
  }
  const base: MediaTrackConstraints = {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  };
  const wanted = deviceId && deviceId !== 'default' ? { ...base, deviceId: { exact: deviceId } } : base;
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: wanted, video: false });
  } catch (err) {
    // The remembered device is gone: fall back to the default input.
    if (wanted !== base && err instanceof DOMException && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
      return navigator.mediaDevices.getUserMedia({ audio: base, video: false });
    }
    throw err;
  }
}

export async function listMicDevices(): Promise<MicDevice[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const all = await navigator.mediaDevices.enumerateDevices();
  return all
    .filter((d) => d.kind === 'audioinput')
    .map((d) => ({ deviceId: d.deviceId, label: d.label, groupId: d.groupId }));
}

/** Label of the default audio output, when the browser exposes it. */
export async function defaultOutputLabel(): Promise<string | null> {
  if (!navigator.mediaDevices?.enumerateDevices) return null;
  const outs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput');
  const def = outs.find((d) => d.deviceId === 'default') ?? outs[0];
  return def?.label ? def.label.replace(/^Default\s*-\s*/i, '') : null;
}

const HEADPHONE_PATTERN = /head(phone|set)|ear(phone|pod|bud)|airpods|buds|beats|bose|sony wh|wh-1000|wf-|in-ear|bluetooth/i;
const SPEAKER_PATTERN = /speaker|display audio|hdmi|monitor/i;

/** Rough guess from a device label: true = headphones, false = speakers, null = unknown. */
export function looksLikeHeadphones(label: string | null): boolean | null {
  if (!label) return null;
  if (HEADPHONE_PATTERN.test(label)) return true;
  if (SPEAKER_PATTERN.test(label)) return false;
  return null;
}

export async function micPermission(): Promise<'granted' | 'denied' | 'prompt' | 'unknown'> {
  try {
    const st = await navigator.permissions.query({ name: 'microphone' as PermissionName });
    return st.state;
  } catch {
    return 'unknown';
  }
}

export function describeMicError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : '';
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Microphone access is blocked. Allow it in Chrome’s site settings (the icon left of the address bar), then try again.';
    case 'NotFoundError':
      return 'No microphone found. Connect one and try again.';
    case 'NotReadableError':
    case 'AbortError':
      return 'The microphone could not be started. Another app may be using it.';
    case 'NotSupportedError':
      return 'This browser cannot record audio here. Use Chrome on localhost.';
    default:
      return `Microphone error: ${errorMessage(err)}`;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
