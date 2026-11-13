/** Pure helpers for the Properties panel's quick fixes and key display. */
import type { Mode, ScoreOverrides } from '../../score/types';

export const MAJOR_TONICS = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
export const MINOR_TONICS = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'G#', 'A', 'Bb', 'B'];
export const BEATS_PER_BAR = [2, 3, 4, 5, 6, 7, 9, 12];

/** "F#" → "F♯", "Bb" → "B♭". */
export function prettyNote(tonic: string): string {
  return tonic.replace('#', '♯').replace(/^([A-G])b/, '$1♭');
}

export function keyLabel(tonic: string, mode: Mode): string {
  return `${prettyNote(tonic)} ${mode}`;
}

/** Is the key one of the choices the key-override menu lists? */
export function isListedKey(tonic: string, mode: Mode): boolean {
  return (mode === 'minor' ? MINOR_TONICS : MAJOR_TONICS).includes(tonic);
}

/** Next tempo multiplier after a ½× or 2× fix, or null when it would leave {½, 1, 2}. */
export function nextTempoMultiplier(current: ScoreOverrides['tempo_multiplier'], factor: 0.5 | 2): 0.5 | 1 | 2 | null {
  const next = current * factor;
  return next === 0.5 || next === 1 || next === 2 ? next : null;
}

/** Shift the downbeat by ±1 beat, wrapping within the bar. */
export function shiftDownbeat(current: number, delta: 1 | -1, beatsPerBar: number): number {
  const n = Math.max(1, Math.round(beatsPerBar));
  return (((current + delta) % n) + n) % n;
}

/** The Properties panel's own fixes (tempo, downbeat, meter, key), back at their defaults. */
export const QUICK_FIX_DEFAULTS: Pick<ScoreOverrides, 'tempo_multiplier' | 'downbeat_shift' | 'beats_per_bar' | 'key'> = {
  tempo_multiplier: 1,
  downbeat_shift: 0,
  beats_per_bar: null,
  key: null,
};

/** True when one of the Properties panel's fixes (tempo, downbeat, meter, key) is in effect. */
export function quickFixesChanged(o: ScoreOverrides): boolean {
  return o.tempo_multiplier !== 1 || o.downbeat_shift !== 0 || o.beats_per_bar !== null || o.key !== null;
}

/** True when any quick fix (or chord/lyric edit) differs from the defaults. */
export function overridesChanged(o: ScoreOverrides): boolean {
  return quickFixesChanged(o) || (o.chord_edits?.length ?? 0) > 0 || (o.lyric_edits?.length ?? 0) > 0;
}

/** "2 chord edits · 1 lyric edit", or '' when there are none. */
export function editsSummary(o: ScoreOverrides): string {
  const parts: string[] = [];
  const chords = o.chord_edits?.length ?? 0;
  const lyrics = o.lyric_edits?.length ?? 0;
  if (chords) parts.push(`${chords} chord edit${chords === 1 ? '' : 's'}`);
  if (lyrics) parts.push(`${lyrics} lyric edit${lyrics === 1 ? '' : 's'}`);
  return parts.join(' · ');
}
