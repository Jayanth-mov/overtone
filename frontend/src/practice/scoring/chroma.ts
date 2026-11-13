/**
 * Pitch-class energy (chroma) from a magnitude spectrum, and the chord check
 * used by guitar practice (docs/spec.md §9): a chord passes when at least 60 %
 * of its pitch classes are present above a threshold and no foreign pitch
 * class is strong. Two additions keep near-miss chords from passing:
 * the root must be among the present tones (relative chords such as G and Em
 * share two of three tones), and a foreign tone a semitone from a *missing*
 * chord tone counts at a lower threshold (E major strummed for E minor).
 *
 * Input is the dB spectrum an AnalyserNode returns (getFloatFrequencyData:
 * Blackman window, |X[k]|/N, 20·log10). The pipeline:
 *  1. pick spectral peaks that stand out from the local noise floor;
 *  2. refine each peak's frequency by parabolic interpolation;
 *  3. attenuate peaks that sit on a non-octave harmonic (3rd, 5th, 6th, 7th…)
 *     of a comparably strong lower peak: those are overtones of a chord tone
 *     (the 3rd harmonic of B is F#, the 5th harmonic of A is C#), not notes;
 *  4. add each peak's magnitude to its pitch class, weighted by how close it is
 *     to an equal-tempered pitch and rolled off above `rolloffHz`.
 */
import { Chord, Note } from 'tonal';

export interface ChromaOptions {
  minHz?: number;
  maxHz?: number;
  /** A peak must rise this many dB above the local noise floor. */
  prominenceDb?: number;
  /** Bins quieter than this (dBFS) are ignored. */
  floorDb?: number;
  /** Contributions above this frequency are scaled by rolloffHz / f. */
  rolloffHz?: number;
  /** Factor applied to a peak explained as an overtone of a lower peak. */
  harmonicAttenuation?: number;
  /**
   * A lower peak explains an overtone when it is at least this fraction of the
   * overtone's magnitude (bass roll-off of small microphones and bright
   * plucks can make a 3rd harmonic louder than its fundamental).
   */
  harmonicBaseRatio?: number;
}

export interface ChromaResult {
  /** 12 values (C..B) normalised so the largest is 1; all zero when nothing was found. */
  chroma: Float64Array;
  /** Sum of the weighted linear magnitudes that contributed (0 when silent). */
  energy: number;
  /** Number of spectral peaks used. */
  peaks: number;
}

const DEFAULTS: Required<ChromaOptions> = {
  minHz: 70,
  maxHz: 2000,
  prominenceDb: 12,
  floorDb: -100,
  rolloffHz: 1000,
  // Tuned on synthetic strums of 20 chords x 2 voicings under clean, laptop-mic,
  // bright-pluck and noisy conditions: 98.8-99.6 % of correct chords pass,
  // 0.7-0.9 % of wrong triads do (mostly major vs parallel minor).
  harmonicAttenuation: 0.15,
  harmonicBaseRatio: 0.2,
};

/** Harmonic numbers whose pitch class differs from the fundamental's. */
const NON_OCTAVE_HARMONICS = [3, 5, 6, 7, 9, 10];
const HARMONIC_TOLERANCE_CENTS = 30;

interface Peak {
  hz: number;
  mag: number;
}

export function spectrumToChroma(db: ArrayLike<number>, sampleRate: number, options: ChromaOptions = {}): ChromaResult {
  const o = { ...DEFAULTS, ...options };
  const n = db.length;
  const chroma = new Float64Array(12);
  if (n < 8) return { chroma, energy: 0, peaks: 0 };
  const binHz = sampleRate / (2 * n);
  const kMin = Math.max(1, Math.ceil(o.minHz / binHz));
  const kMax = Math.min(n - 2, Math.floor(o.maxHz / binHz));
  if (kMax <= kMin) return { chroma, energy: 0, peaks: 0 };

  const floorAt = noiseFloor(db, kMin, kMax, o.floorDb);

  const peaks: Peak[] = [];
  for (let k = kMin; k <= kMax; k++) {
    const b = val(db[k], o.floorDb);
    if (b <= o.floorDb) continue;
    const a = val(db[k - 1], o.floorDb);
    const c = val(db[k + 1], o.floorDb);
    if (!(b > a && b >= c)) continue;
    if (b - floorAt(k) < o.prominenceDb) continue;
    const denom = a - 2 * b + c;
    const p = denom < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / denom)) : 0;
    const peakDb = b - 0.25 * (a - c) * p;
    peaks.push({ hz: (k + p) * binHz, mag: 10 ** (peakDb / 20) });
  }

  let energy = 0;
  for (let j = 0; j < peaks.length; j++) {
    const pk = peaks[j];
    let factor = 1;
    for (let i = 0; i < j; i++) {
      const base = peaks[i];
      if (base.mag < o.harmonicBaseRatio * pk.mag) continue;
      const ratio = pk.hz / base.hz;
      const h = Math.round(ratio);
      if (!NON_OCTAVE_HARMONICS.includes(h)) continue;
      if (Math.abs(1200 * Math.log2(ratio / h)) <= HARMONIC_TOLERANCE_CENTS) {
        factor = Math.min(factor, o.harmonicAttenuation);
      }
    }
    const midi = 69 + 12 * Math.log2(pk.hz / 440);
    const nearest = Math.round(midi);
    const dev = midi - nearest;
    const tune = Math.cos(Math.PI * dev) ** 2;
    const roll = pk.hz <= o.rolloffHz ? 1 : o.rolloffHz / pk.hz;
    const w = pk.mag * tune * roll * factor;
    chroma[((nearest % 12) + 12) % 12] += w;
    energy += w;
  }

  let max = 0;
  for (let i = 0; i < 12; i++) max = Math.max(max, chroma[i]);
  if (max > 0) for (let i = 0; i < 12; i++) chroma[i] /= max;
  return { chroma, energy, peaks: peaks.length };
}

function val(v: number, floor: number): number {
  return Number.isFinite(v) ? v : floor;
}

/**
 * Local noise floor: the median dB of half-octave bands, linearly interpolated
 * between band centres. Peaks are measured against it.
 */
function noiseFloor(db: ArrayLike<number>, kMin: number, kMax: number, floorDb: number): (k: number) => number {
  const centres: number[] = [];
  const medians: number[] = [];
  for (let lo = kMin; lo <= kMax; ) {
    const hi = Math.min(kMax, Math.max(lo + 8, Math.floor(lo * Math.SQRT2)));
    const vals: number[] = [];
    for (let k = lo; k <= hi; k++) vals.push(val(db[k], floorDb));
    vals.sort((a, b) => a - b);
    centres.push((lo + hi) / 2);
    medians.push(vals[vals.length >> 1]);
    lo = hi + 1;
  }
  return (k: number) => {
    if (k <= centres[0]) return medians[0];
    for (let i = 1; i < centres.length; i++) {
      if (k <= centres[i]) {
        const f = (k - centres[i - 1]) / (centres[i] - centres[i - 1]);
        return medians[i - 1] + f * (medians[i] - medians[i - 1]);
      }
    }
    return medians[medians.length - 1];
  };
}

// --------------------------------------------------------------------------- //
// Chord symbols → pitch classes
// --------------------------------------------------------------------------- //

export interface ParsedChord {
  /** Pitch class of the chord root (not the slash bass): G for "G/B". */
  root: number;
  /** All sounding pitch classes, ascending, including a slash bass. */
  pcs: number[];
}

const chordCache = new Map<string, ParsedChord | null>();

/**
 * Root and sounding pitch classes (0 = C) of a chord symbol such as "Am7",
 * "G/B", "F#m7b5", "Bbsus4", "C5". Returns null for "N.C." and anything unparseable.
 */
export function parseChordSymbol(symbol: string): ParsedChord | null {
  const key = symbol.trim();
  if (chordCache.has(key)) return chordCache.get(key) ?? null;
  const pcs = parseChord(key);
  const root = pcs ? rootOf(key) : null;
  const parsed = pcs && root !== null ? { root, pcs } : null;
  chordCache.set(key, parsed);
  return parsed;
}

/** Sounding pitch classes of a chord symbol, or null for "N.C."/unparseable. */
export function chordPitchClasses(symbol: string): number[] | null {
  return parseChordSymbol(symbol)?.pcs ?? null;
}

function rootOf(symbol: string): number | null {
  const m = /^([A-Ga-g])([#b♯♭]*)/.exec(symbol.trim());
  if (!m) return null;
  const name = m[1].toUpperCase() + m[2].replace(/♯/g, '#').replace(/♭/g, 'b');
  const ch = Note.chroma(name);
  return typeof ch === 'number' && Number.isFinite(ch) ? ch : null;
}

function parseChord(raw: string): number[] | null {
  if (!raw || /^(n\.?c\.?|n|x|-|none)$/i.test(raw)) return null;
  let s = raw
    .replace(/♯/g, '#')
    .replace(/♭/g, 'b')
    .replace(/[()]/g, '')
    .replace(/\s+/g, '');
  // Harte-style "A:min7" → "Amin7"
  s = s.replace(/^([A-Ga-g][#b]*):/, '$1');
  const fromTonal = tonalPcs(s) ?? tonalPcs(normaliseQuality(s));
  if (fromTonal) return fromTonal;
  return fallbackPcs(s);
}

function normaliseQuality(s: string): string {
  const m = /^([A-Ga-g][#b]*)([^/]*)(\/.*)?$/.exec(s);
  if (!m) return s;
  const [, root, q, bass = ''] = m;
  const map: Record<string, string> = {
    maj: '',
    major: '',
    min: 'm',
    minor: 'm',
    hdim7: 'm7b5',
    hdim: 'm7b5',
    'ø': 'm7b5',
    'ø7': 'm7b5',
    '°': 'dim',
    '°7': 'dim7',
    o: 'dim',
    min6: 'm6',
    min7: 'm7',
    min9: 'm9',
    min11: 'm11',
    mmaj7: 'mMaj7',
    minmaj7: 'mMaj7',
    'm(maj7)': 'mMaj7',
    dom7: '7',
    sus: 'sus4',
  };
  return `${root}${map[q] ?? q}${bass}`;
}

function tonalPcs(s: string): number[] | null {
  const c = Chord.get(s);
  if (c.empty || c.notes.length === 0) return null;
  const pcs = new Set<number>();
  for (const n of c.notes) {
    const ch = Note.chroma(n);
    if (typeof ch === 'number' && Number.isFinite(ch)) pcs.add(ch);
  }
  return pcs.size ? [...pcs].sort((a, b) => a - b) : null;
}

/** Last-resort parser: root + rough quality (+ 7th) + slash bass. */
function fallbackPcs(s: string): number[] | null {
  const m = /^([A-Ga-g][#b]*)([^/]*)(?:\/([A-Ga-g][#b]*))?/.exec(s);
  if (!m) return null;
  const root = Note.chroma(m[1].charAt(0).toUpperCase() + m[1].slice(1));
  if (typeof root !== 'number' || !Number.isFinite(root)) return null;
  const q = m[2].toLowerCase();
  let intervals: number[];
  if (/^(dim|o|°)/.test(q)) intervals = [0, 3, 6];
  else if (/^(aug|\+)/.test(q)) intervals = [0, 4, 8];
  else if (/sus2/.test(q)) intervals = [0, 2, 7];
  else if (/sus/.test(q)) intervals = [0, 5, 7];
  else if (/^5/.test(q)) intervals = [0, 7];
  else if (/^m(?!aj)|^min|^-/.test(q)) intervals = [0, 3, 7];
  else intervals = [0, 4, 7];
  if (/maj7|Δ/.test(q)) intervals.push(11);
  else if (/7|9|11|13/.test(q)) intervals.push(10);
  const pcs = new Set(intervals.map((i) => (root + i) % 12));
  if (m[3]) {
    const b = Note.chroma(m[3].charAt(0).toUpperCase() + m[3].slice(1));
    if (typeof b === 'number' && Number.isFinite(b)) pcs.add(b);
  }
  return [...pcs].sort((a, b) => a - b);
}

// --------------------------------------------------------------------------- //
// The chord check
// --------------------------------------------------------------------------- //

export interface ChordCheckOptions {
  /** A chord tone counts as present at this fraction of the strongest pitch class. */
  presentThreshold?: number;
  /** A non-chord pitch class at or above this fraction of the strongest is "strong". */
  foreignThreshold?: number;
  /** Fraction of the chord's pitch classes that must be present. */
  requiredRatio?: number;
  /**
   * A non-chord pitch class a semitone away from a *missing* chord tone is
   * foreign from this (lower) fraction on: G# where Em's G should be is the
   * classic wrong-quality error (E major strummed for E minor).
   */
  displacedThreshold?: number;
  /**
   * When set, this pitch class (the chord root) must be present too. Relative
   * chords share two of three tones (G = G B D, Em = E G B), so without it a
   * G strummed over an Em passes whenever its D is a single quiet string.
   */
  root?: number | null;
}

export interface ChordCheck {
  pass: boolean;
  /** The root was required and missing. */
  rootMissing: boolean;
  /** present / chord tones. */
  ratio: number;
  present: number[];
  missing: number[];
  /** Strong pitch classes that are not in the chord. */
  foreign: number[];
}

export const CHORD_CHECK_DEFAULTS: Required<Omit<ChordCheckOptions, 'root'>> = {
  presentThreshold: 0.2,
  foreignThreshold: 0.35,
  requiredRatio: 0.6,
  displacedThreshold: 0.15,
};

export function checkChord(chroma: ArrayLike<number>, pcs: readonly number[], options: ChordCheckOptions = {}): ChordCheck {
  const o = { ...CHORD_CHECK_DEFAULTS, ...options };
  const inChord = new Set(pcs);
  const present: number[] = [];
  const missing: number[] = [];
  const foreign: number[] = [];
  let max = 0;
  for (let i = 0; i < 12; i++) max = Math.max(max, chroma[i] ?? 0);
  if (max <= 0 || pcs.length === 0) {
    return { pass: false, rootMissing: false, ratio: 0, present, missing: [...pcs], foreign };
  }
  for (let pc = 0; pc < 12; pc++) {
    if (!inChord.has(pc)) continue;
    ((chroma[pc] ?? 0) / max >= o.presentThreshold ? present : missing).push(pc);
  }
  for (let pc = 0; pc < 12; pc++) {
    if (inChord.has(pc)) continue;
    const v = (chroma[pc] ?? 0) / max;
    const displaced = missing.includes((pc + 1) % 12) || missing.includes((pc + 11) % 12);
    if (v >= o.foreignThreshold || (displaced && v >= o.displacedThreshold)) foreign.push(pc);
  }
  const ratio = present.length / pcs.length;
  const root = options.root;
  const rootMissing = root !== undefined && root !== null && inChord.has(root) && !present.includes(root);
  return {
    pass: ratio >= o.requiredRatio - 1e-9 && foreign.length === 0 && !rootMissing,
    rootMissing,
    ratio,
    present,
    missing,
    foreign,
  };
}
