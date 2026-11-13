/**
 * Mixer maths: DAW-style mute/solo, dB conversions and the fader taper.
 * Pure functions (unit-tested in mixing.test.ts), shared by the engine and the
 * Mixer/Playback panels.
 */
import { MAX_GAIN, type StemMix } from './types';

export const DEFAULT_STEM_MIX: StemMix = Object.freeze({ gain: 1, muted: false, solo: false }) as StemMix;

/** True when any of the given stems is soloed. */
export function anySolo(stems: Record<string, StemMix>, names: readonly string[]): boolean {
  return names.some((n) => stems[n]?.solo);
}

/**
 * Whether a stem is heard, like a DAW mixer: while any stem is soloed only the
 * soloed ones play; a muted stem is silent even when soloed (mute wins).
 */
export function isAudible(stems: Record<string, StemMix>, name: string, names: readonly string[]): boolean {
  const s = stems[name] ?? DEFAULT_STEM_MIX;
  if (s.muted) return false;
  return anySolo(stems, names) ? !!s.solo : true;
}

/** Linear gain applied to each stem (fader × mute/solo gate). */
export function effectiveGains(stems: Record<string, StemMix>, names: readonly string[]): Record<string, number> {
  const solo = anySolo(stems, names);
  const out: Record<string, number> = {};
  for (const n of names) {
    const s = stems[n] ?? DEFAULT_STEM_MIX;
    out[n] = s.muted || (solo && !s.solo) ? 0 : clampGain(s.gain);
  }
  return out;
}

/** Exclusive solo (Alt/Option-click): solo `name` alone, or clear all solos if it already is the only one. */
export function exclusiveSolo(stems: Record<string, StemMix>, names: readonly string[], name: string): Record<string, Partial<StemMix>> {
  const onlyThis = names.every((n) => (n === name ? !!stems[n]?.solo : !stems[n]?.solo));
  const out: Record<string, Partial<StemMix>> = {};
  for (const n of names) out[n] = { solo: onlyThis ? false : n === name };
  return out;
}

export function clampGain(g: number, max = MAX_GAIN): number {
  return Number.isFinite(g) ? Math.min(max, Math.max(0, g)) : 1;
}

export function gainToDb(g: number): number {
  return g > 0 ? 20 * Math.log10(g) : -Infinity;
}

export function dbToGain(db: number): number {
  return Number.isFinite(db) ? Math.pow(10, db / 20) : 0;
}

/**
 * Parse a typed gain in dB: "-6", "+3.5", "-6 dB", "-4,5" (decimal comma),
 * "-inf" / "-∞" (silence). Returns null when it is not a number.
 */
export function parseDb(raw: string): number | null {
  const s = raw.trim().replace(',', '.').replace(/\s*db$/i, '').trim();
  if (/^-?(inf(inity)?|∞)$/i.test(s)) return -Infinity;
  if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(s)) return null;
  const v = Number(s);
  return Number.isFinite(v) ? v : null;
}

/** "+0.0", "-3.5", "-∞" (dB with sign, tabular). */
export function formatDb(db: number, digits = 1): string {
  if (!Number.isFinite(db) || db <= -120) return '-∞';
  const v = Math.abs(db) < 0.5 * Math.pow(10, -digits) ? 0 : db;
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}`;
}

/**
 * Fader taper: position 0..1 ↔ dB, piecewise linear like a console fader
 * (+6 dB at the top, 0 dB at 80 %, finer resolution near unity, -∞ at the bottom).
 */
const TAPER: ReadonlyArray<readonly [number, number]> = [
  [0.02, -72],
  [0.12, -48],
  [0.25, -30],
  [0.4, -18],
  [0.6, -8],
  [0.8, 0],
  [1, 6],
];

export function faderPosToDb(pos: number): number {
  if (!(pos > TAPER[0][0])) return -Infinity;
  if (pos >= 1) return TAPER[TAPER.length - 1][1];
  for (let i = 1; i < TAPER.length; i++) {
    const [p1, d1] = TAPER[i];
    if (pos <= p1) {
      const [p0, d0] = TAPER[i - 1];
      return d0 + ((pos - p0) / (p1 - p0)) * (d1 - d0);
    }
  }
  return TAPER[TAPER.length - 1][1];
}

export function dbToFaderPos(db: number): number {
  if (!Number.isFinite(db) || db <= TAPER[0][1]) return 0;
  if (db >= TAPER[TAPER.length - 1][1]) return 1;
  for (let i = 1; i < TAPER.length; i++) {
    const [p1, d1] = TAPER[i];
    if (db <= d1) {
      const [p0, d0] = TAPER[i - 1];
      return p0 + ((db - d0) / (d1 - d0)) * (p1 - p0);
    }
  }
  return 1;
}

export function faderPosToGain(pos: number): number {
  return clampGain(dbToGain(faderPosToDb(pos)));
}

export function gainToFaderPos(g: number): number {
  return dbToFaderPos(gainToDb(g));
}

/** Tick marks for fader scales (dB values that have a label). */
export const FADER_TICKS_DB = [6, 0, -6, -12, -18, -24, -30, -40, -48, -60] as const;
