/**
 * Latency model for practice scoring.
 *
 * What the player hears is late by the true output latency L_out. What the
 * microphone records reaches us late by the input latency L_in. Calibration
 * measures the round trip RT = L_out + L_in on the AudioContext clock (a click
 * scheduled at T is found in the mic stream at T + RT).
 *
 * `engine.getTime()` already subtracts the engine's own estimate of the output
 * latency (L_eng = engine.getOutputLatency()), so it reports the song position
 * being heard *if that estimate is right*. Therefore:
 *
 * - Microphone: a mic frame stamped with context time c was produced while the
 *   player heard the audio rendered at c − RT, which getTime() reported when
 *   the context clock read c − RT + L_eng. So we read the clock at
 *   c − (RT − L_eng) − trim.
 * - MIDI: a key press at performance time p has no input latency worth
 *   speaking of, but the player was hearing audio that is L_out old, and L_out
 *   may differ from the engine's estimate (e.g. Bluetooth or an audio
 *   interface). We read the clock at p − (L_out − L_eng) − trim, with
 *   L_out ≈ RT − L_in when calibrated and L_eng otherwise.
 *
 * Trims are the user's manual offsets: a positive trim means "my input is being
 * judged late, move it earlier".
 */

export interface LatencyInputs {
  /** Measured round trip for the current microphone (ms), or null when not calibrated. */
  roundTripMs: number | null;
  /** Estimated microphone input latency (ms). */
  inputLatencyMs: number;
  /** engine.getOutputLatency() in ms. */
  engineOutputMs: number;
  micTrimMs: number;
  midiTrimMs: number;
}

/** Default input latency when the browser does not report one (built-in Mac mic in Chrome). */
export const DEFAULT_INPUT_LATENCY_MS = 12;

/** Round trip used for scoring: measured, or estimated from the engine and input latencies. */
export function effectiveRoundTripMs(m: LatencyInputs): number {
  return m.roundTripMs ?? m.engineOutputMs + m.inputLatencyMs;
}

/** Best estimate of the true output latency (ms). */
export function trueOutputLatencyMs(m: LatencyInputs): number {
  if (m.roundTripMs == null) return m.engineOutputMs;
  return Math.max(0, m.roundTripMs - m.inputLatencyMs);
}

/** Seconds to subtract from a mic frame's context time before reading the song clock. */
export function micShiftSec(m: LatencyInputs): number {
  return (effectiveRoundTripMs(m) - m.engineOutputMs + m.micTrimMs) / 1000;
}

/** Seconds to subtract from a MIDI event's performance time before reading the song clock. */
export function midiShiftSec(m: LatencyInputs): number {
  return (trueOutputLatencyMs(m) - m.engineOutputMs + m.midiTrimMs) / 1000;
}
