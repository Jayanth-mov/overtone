/**
 * Guitar knowledge: tunings, chord shapes from chords-db, how hard a shape is,
 * and the capo search ("which capo fret gives the easiest shapes for this
 * song, weighted by how long each chord lasts").
 *
 * Conventions: string 1 is the highest string (as in tab); frets are absolute
 * fret numbers counted from the capo (0 = open string with the capo on).
 */
import guitarDb from '@tombatossals/chords-db/lib/guitar.json';
import { chordIntervals, chordWithNames, isNoChord, parseChordSymbol, simplifySuffix } from './chords';
import { mod12 } from './music';

/** Standard guitar tuning, string 1 (high E4) first. */
export const GUITAR_TUNING = [64, 59, 55, 50, 45, 40];
/** Standard 4-string bass tuning, string 1 (G2) first. */
export const BASS_TUNING = [43, 38, 33, 28];
/** Shape names guitarists use for each pitch class (as in chords-db). */
export const GUITAR_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'] as const;
const DB_KEYS = ['C', 'Csharp', 'D', 'Eb', 'E', 'F', 'Fsharp', 'G', 'Ab', 'A', 'Bb', 'B'];
const DB_BASS_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'Bb', 'B'];

interface DbPosition {
  frets: number[]; // low E → high e, relative to baseFret (1 = baseFret), -1 = muted
  fingers: number[];
  baseFret: number;
  barres: number[];
  capo?: boolean;
  midi?: number[];
}
interface DbChord {
  key: string;
  suffix: string;
  positions: DbPosition[];
}
const DB = guitarDb as unknown as { chords: Record<string, DbChord[]>; suffixes: string[] };

export interface GuitarShape {
  /** Shape name as fingered ("Am", "G/B"). */
  name: string;
  /** Frets per string, string 1 (high e) first; -1 = muted, 0 = open; counted from the capo. */
  frets: number[];
  /** Finger per string (same order); 0 = none. */
  fingers: number[];
  /** First fret of the diagram window (1 = the nut). */
  baseFret: number;
  /** Frets that carry a barre. */
  barres: number[];
  /** Lower is easier; open chords ≈ 0.5–1.5, barre chords ≈ 4–5. */
  difficulty: number;
}

// Map chord-tone signatures to chords-db suffixes (computed once from tonal).
const TONAL_ALIAS: Record<string, string> = {
  major: '', minor: 'm', mmaj7: 'mMaj7', mmaj9: 'mMaj9', aug7: '7#5', aug9: '9#5', alt: '7alt', '7sg': '',
  mmaj7b5: '', mmaj11: '',
};
let suffixIndex: Map<string, string> | null = null;
function signature(intervals: number[]): string {
  return [...new Set(intervals.map(mod12))].sort((a, b) => a - b).join(',');
}
function dbSuffixIndex(): Map<string, string> {
  if (suffixIndex) return suffixIndex;
  suffixIndex = new Map();
  for (const s of DB.suffixes) {
    if (s.includes('/')) continue;
    const alias = s in TONAL_ALIAS ? TONAL_ALIAS[s] : s;
    if (alias === '' && s !== 'major') continue;
    const info = chordIntervals(alias);
    if (!info.known && s !== 'major') continue;
    const sig = signature(info.intervals);
    if (!suffixIndex.has(sig)) suffixIndex.set(sig, s);
  }
  return suffixIndex;
}

/** chords-db suffix for a chord suffix, reducing extensions until one exists. */
export function dbSuffixFor(suffix: string): string {
  const idx = dbSuffixIndex();
  const iv = chordIntervals(suffix).intervals.map(mod12);
  const exact = idx.get(signature(iv));
  if (exact) return exact;
  // Seventh-chord level: drop 9ths, 11ths and 13ths (keep sus tones when there is no third).
  const hasThird = iv.includes(3) || iv.includes(4);
  const seventh = iv.filter((x) => [0, 3, 4, 6, 7, 8, 10, 11].includes(x) || (!hasThird && (x === 2 || x === 5)));
  const s7 = idx.get(signature(seventh));
  if (s7) return s7;
  const triad = simplifySuffix(suffix);
  return { '': 'major', m: 'minor', dim: 'dim', aug: 'aug', sus2: 'sus2', sus4: 'sus4', '5': 'major' }[triad] ?? 'major';
}

/** Difficulty of a shape: fingers, barres, stretch, height and muted inner strings. */
export function shapeDifficulty(frets: number[], fingers: number[], barres: number[]): number {
  const fretted = frets.filter((f) => f > 0);
  if (fretted.length === 0) return 0.2;
  const maxF = Math.max(...fretted);
  const minF = Math.min(...fretted);
  const fingerCount = new Set(fingers.filter((f) => f > 0)).size || fretted.length;
  let d = fingerCount * 0.35;
  if (barres.length > 0) {
    const barreFret = Math.min(...barres);
    const covered = frets.filter((f) => f >= barreFret).length;
    d += covered >= 5 ? 3 : 2;
  }
  if (minF > 1) d += 0.25 * (minF - 1);
  if (maxF > 4) d += 0.3 * (maxF - 4);
  const span = maxF - minF;
  if (span > 2) d += (span - 2) * 0.8;
  // Muted strings between sounding strings are hard to damp.
  const sounding = frets.map((f, i) => (f >= 0 ? i : -1)).filter((i) => i >= 0);
  if (sounding.length > 0) {
    for (let i = sounding[0]; i <= sounding[sounding.length - 1]; i++) if (frets[i] < 0) d += 1.2;
  }
  if (sounding.length < 4) d += 0.6;
  d -= 0.15 * frets.filter((f) => f === 0).length;
  return Math.max(0.1, Math.round(d * 100) / 100);
}

function toShape(pos: DbPosition, name: string): GuitarShape {
  const abs = (f: number) => (f > 0 ? pos.baseFret + f - 1 : f);
  const frets = [...pos.frets].reverse().map(abs);
  const fingers = [...pos.fingers].reverse();
  const barres = pos.barres.map(abs);
  return { name, frets, fingers, baseFret: pos.baseFret, barres, difficulty: shapeDifficulty(frets, fingers, barres) };
}

const shapeCache = new Map<string, GuitarShape[]>();

/**
 * All chords-db shapes for a chord, easiest first. Slash chords use a
 * dedicated slash shape when chords-db has one, else the plain chord.
 */
export function shapesFor(rootPc: number, suffix: string, bassPc: number | null = null): GuitarShape[] {
  const key = `${mod12(rootPc)}|${suffix}|${bassPc ?? ''}`;
  const hit = shapeCache.get(key);
  if (hit) return hit;
  const list = DB.chords[DB_KEYS[mod12(rootPc)]] ?? [];
  const dbSuffix = dbSuffixFor(suffix);
  const plainName = chordWithNames(`C${suffix}`, mod12(rootPc), GUITAR_NAMES);
  const out: GuitarShape[] = [];
  const plain = list.find((c) => c.suffix === dbSuffix);
  for (const p of plain?.positions ?? []) {
    const s = toShape(p, plainName);
    if (bassPc !== null && mod12(bassPc) !== mod12(rootPc)) s.difficulty += 0.3;
    out.push(s);
  }
  if (bassPc !== null && mod12(bassPc) !== mod12(rootPc) && (dbSuffix === 'major' || dbSuffix === 'minor')) {
    const slashSuffix = `${dbSuffix === 'minor' ? 'm' : ''}/${DB_BASS_NAMES[mod12(bassPc)]}`;
    const slash = list.find((c) => c.suffix === slashSuffix);
    const name = `${plainName}/${GUITAR_NAMES[mod12(bassPc)]}`;
    for (const p of slash?.positions ?? []) out.push(toShape(p, name));
  }
  out.sort((a, b) => a.difficulty - b.difficulty);
  shapeCache.set(key, out);
  return out;
}

/** Highest fret a shape uses. */
export function shapeMaxFret(shape: GuitarShape): number {
  return Math.max(0, ...shape.frets);
}

/** The easiest shape for a chord symbol, optionally limited to shapes within `maxFret`. */
export function bestShape(symbol: string, opts: { maxFret?: number } = {}): GuitarShape | null {
  if (isNoChord(symbol)) return null;
  const p = parseChordSymbol(symbol);
  if (!p) return null;
  const shapes = shapesFor(p.rootPc, p.suffix, p.bassPc);
  if (shapes.length === 0) return null;
  if (opts.maxFret !== undefined) {
    const within = shapes.find((s) => shapeMaxFret(s) <= opts.maxFret!);
    if (within) return within;
  }
  return shapes[0];
}

/** Sounding MIDI pitches of a shape, low to high (string 6 → 1). */
export function shapePitches(shape: GuitarShape, capo: number, tuning: number[] = GUITAR_TUNING): number[] {
  const out: number[] = [];
  for (let i = shape.frets.length - 1; i >= 0; i--) {
    if (shape.frets[i] >= 0 && i < tuning.length) out.push(tuning[i] + capo + shape.frets[i]);
  }
  return out;
}

export interface CapoChord {
  /** Sounding chord symbol. */
  symbol: string;
  /** Weight, usually the chord's duration in ticks. */
  dur: number;
}

export interface CapoResult {
  capo: number;
  /** Average weighted difficulty for each capo fret 0..maxCapo (lower is easier). */
  costs: number[];
}

/** Default penalty per capo fret, so a capo is only used when it really simplifies the shapes. */
const CAPO_FRET_PENALTY = 0.12;

/**
 * Try capo frets 0..maxCapo and return the one whose chord shapes are easiest
 * overall, weighting each chord by its duration.
 */
export function searchCapo(chords: CapoChord[], opts: { maxCapo?: number; maxFret?: number; fretPenalty?: number } = {}): CapoResult {
  const fretPenalty = opts.fretPenalty ?? CAPO_FRET_PENALTY;
  const maxCapo = opts.maxCapo ?? 7;
  const usable = chords
    .map((c) => ({ p: parseChordSymbol(c.symbol), dur: Math.max(0, c.dur) }))
    .filter((c): c is { p: NonNullable<ReturnType<typeof parseChordSymbol>>; dur: number } => c.p !== null && c.dur > 0);
  const costs: number[] = [];
  if (usable.length === 0) return { capo: 0, costs: new Array(maxCapo + 1).fill(0) };
  const total = usable.reduce((a, c) => a + c.dur, 0);
  for (let capo = 0; capo <= maxCapo; capo++) {
    let sum = 0;
    for (const { p, dur } of usable) {
      const shapes = shapesFor(p.rootPc - capo, p.suffix, p.bassPc === null ? null : p.bassPc - capo);
      let best = shapes[0];
      if (opts.maxFret !== undefined) best = shapes.find((s) => shapeMaxFret(s) <= opts.maxFret!) ?? shapes[0];
      sum += dur * (best ? best.difficulty : 8);
    }
    costs.push(Math.round((sum / total + fretPenalty * capo) * 1000) / 1000);
  }
  let capo = 0;
  for (let c = 1; c < costs.length; c++) if (costs[c] < costs[capo] - 1e-9) capo = c;
  return { capo, costs };
}
