/**
 * AudioWorklet processor that forwards microphone samples to the main thread
 * in blocks, each stamped with the AudioContext frame index of its first
 * sample. Frame stamps put mic audio on the same clock as playback, which is
 * what latency calibration and scoring need.
 *
 * The processor has no imports, so it is loaded from a Blob URL: no bundler
 * configuration, and it works the same in dev, production and tests.
 */

export const CAPTURE_PROCESSOR_NAME = 'overtone-practice-capture';

export const CAPTURE_WORKLET_SOURCE = `
class OvertonePracticeCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.size = o.blockSize || 1024;
    this.buf = new Float32Array(this.size);
    this.fill = 0;
    this.start = 0;
    this.alive = true;
    this.port.onmessage = (e) => { if (e.data === 'stop') this.alive = false; };
  }
  process(inputs) {
    if (!this.alive) return false;
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const chans = input.length;
    const n = input[0].length;
    for (let i = 0; i < n; i++) {
      let v = input[0][i];
      if (chans > 1) {
        for (let c = 1; c < chans; c++) v += input[c][i];
        v /= chans;
      }
      if (this.fill === 0) this.start = currentFrame + i;
      this.buf[this.fill++] = v;
      if (this.fill === this.size) {
        this.port.postMessage({ frame: this.start, samples: this.buf }, [this.buf.buffer]);
        this.buf = new Float32Array(this.size);
        this.fill = 0;
      }
    }
    return true;
  }
}
registerProcessor('${CAPTURE_PROCESSOR_NAME}', OvertonePracticeCapture);
`;

const loaded = new WeakMap<BaseAudioContext, Promise<void>>();

/** Register the capture processor on a context (once per context). */
export function loadCaptureWorklet(ctx: BaseAudioContext): Promise<void> {
  let p = loaded.get(ctx);
  if (!p) {
    const url = URL.createObjectURL(new Blob([CAPTURE_WORKLET_SOURCE], { type: 'text/javascript' }));
    p = ctx.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
    p.catch(() => loaded.delete(ctx));
    loaded.set(ctx, p);
  }
  return p;
}
