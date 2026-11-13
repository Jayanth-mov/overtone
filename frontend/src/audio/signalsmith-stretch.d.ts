/**
 * Types for the `signalsmith-stretch` package (MIT; JS/WASM AudioWorklet build
 * of Signalsmith Stretch). The package ships no declarations.
 */
declare module 'signalsmith-stretch' {
  export interface StretchScheduleOptions {
    /**
     * Context time from which this entry applies. NB: the processor drops every
     * entry at or after `outputTime` (default: currentTime) before adding this one,
     * so pass it explicitly to keep earlier future entries.
     */
    outputTime?: number;
    /** Context time of the change (defaults to outputTime). */
    output?: number;
    active?: boolean;
    /** Position in the input buffers (s). */
    input?: number;
    rate?: number;
    semitones?: number;
    tonalityHz?: number;
    formantSemitones?: number;
    formantCompensation?: boolean;
    formantBaseHz?: number;
    loopStart?: number;
    loopEnd?: number;
  }

  export interface StretchNode extends AudioWorkletNode {
    /** Last input position reported by the processor (s). */
    inputTime: number;
    schedule(options: StretchScheduleOptions, adjustPrevious?: boolean): Promise<unknown>;
    start(when?: number | StretchScheduleOptions, offset?: number, duration?: number, rate?: number, semitones?: number): Promise<unknown>;
    stop(when?: number): Promise<unknown>;
    /** Appends one block of input (one Float32Array per channel, equal lengths); resolves to the new buffer end (s). */
    addBuffers(buffers: Float32Array[], transfer?: Transferable[]): Promise<number>;
    dropBuffers(toSeconds?: number): Promise<{ start: number; end: number }>;
    /** Input + output latency of the processor (s). */
    latency(): Promise<number>;
    configure(config: { blockMs?: number | null; intervalMs?: number; splitComputation?: boolean; preset?: 'default' | 'cheaper' }): Promise<unknown>;
    setUpdateInterval(seconds: number, callback?: (inputTime: number) => void): Promise<unknown>;
  }

  export interface StretchFactory {
    (context: BaseAudioContext, options?: AudioWorkletNodeOptions): Promise<StretchNode>;
    /** Optional URL of the processor module; by default it is built from the function source as a Blob URL. */
    moduleUrl?: string;
  }

  const SignalsmithStretch: StretchFactory;
  export default SignalsmithStretch;
}
