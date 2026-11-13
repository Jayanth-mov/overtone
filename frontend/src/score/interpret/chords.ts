/**
 * Chord-symbol maths: parse display symbols ("F#m7b5", "G/B", "N.C."),
 * transpose them with key-aware spelling, reduce them to triads, and list
 * their chord tones. Chord types come from tonal's dictionary so every common
 * alias ("maj7", "Δ", "-7", "ø", "7sus4", "add9"…) is understood.
 */
import { ChordType, Interval } from 'tonal';
import { mod12, parseNoteName, pcOf, spellPc, type KeyContext, type Letter, LETTERS } from './music';

export const NO_CHORD = 'N.C.';

export interface ParsedChord {
  /** Root as written ("F#"). */
  root: string;
  rootPc: number;
  /** Everything between root and slash ("m7b5"). */
  suffix: string;
  bass: string | null;
  bassPc: number | null;
}

export function isNoChord(symbol: string | null | undefined): boolean {
  if (!symbol) return true;
  const s = symbol.trim().toUpperCase().replace(/\./g, '');
  return s === '' || s === 'N' || s === 'NC' || s === 'X';
}

/** Normalise a suffix so tonal recognises it ("min7" → "m7", "7(b9)" → "7b9", "6/9" → "69"). */
export function normalizeSuffix(suffix: string): string {
  let s = suffix.trim();
  s = s.replace(/[()]/g, '');
  s = s.replace(/^min(?!or)/, 'm').replace(/^mi(?=\d|$)/, 'm');
  s = s.replace(/^major$/i, '').replace(/^minor$/i, 'm');
  s = s.replace(/6\/9/, '69');
  s = s.replace(/♭/g, 'b').replace(/♯/g, '#');
  return s;
}

const CHORD_RE = /^\s*([A-Ga-g](?:##|bb|#|b|♯|♭)?)(.*?)(?:\/([A-Ga-g](?:#|b|♯|♭)?))?\s*$/;

export function parseChordSymbol(symbol: string): ParsedChord | null {
  if (isNoChord(symbol)) return null;
  const m = CHORD_RE.exec(symbol.replace(/6\/9/, '69'));
  if (!m) return null;
  const root = m[1][0].toUpperCase() + m[1].slice(1).replace('♯', '#').replace('♭', 'b');
  const rootPc = pcOf(root);
  if (rootPc === null) return null;
  const bass = m[3] ? m[3][0].toUpperCase() + m[3].slice(1).replace('♯', '#').replace('♭', 'b') : null;
  return { root, rootPc, suffix: m[2] ?? '', bass, bassPc: bass ? pcOf(bass) : null };
}

/** Harte-style quality names used by the score (ChordEvent.quality) → display suffix. */
const QUALITY_SUFFIX: Record<string, string> = {
  maj: '', major: '', min: 'm', minor: 'm', dim: 'dim', aug: 'aug', sus2: 'sus2', sus4: 'sus4',
  '7': '7', maj7: 'maj7', min7: 'm7', hdim7: 'm7b5', dim7: 'dim7', minmaj7: 'mMaj7', maj6: '6', '6': '6',
  min6: 'm6', '9': '9', maj9: 'maj9', min9: 'm9', '11': '11', min11: 'm11', '13': '13', maj13: 'maj13',
  min13: 'm13', '5': '5', '1': '5', 'sus4(b7)': '7sus4', '7sus4': '7sus4', add9: 'add9', madd9: 'madd9',
};

export function suffixForQuality(quality: string): string {
  return QUALITY_SUFFIX[quality] ?? normalizeSuffix(quality);
}

interface ChordShapeInfo {
  /** Semitones above the root, root (0) first, unique, in stacking order. */
  intervals: number[];
  /** True when tonal knows the suffix. */
  known: boolean;
}

const intervalCache = new Map<string, ChordShapeInfo>();

/** Chord tones of a suffix as semitones above the root. Unknown suffixes fall back by keyword. */
export function chordIntervals(suffix: string): ChordShapeInfo {
  const key = normalizeSuffix(suffix);
  const cached = intervalCache.get(key);
  if (cached) return cached;
  let info: ChordShapeInfo;
  const type = ChordType.get(key === '' ? 'M' : key);
  if (!type.empty && type.intervals.length > 0) {
    const semis: number[] = [];
    for (const iv of type.intervals) {
      const st = Interval.semitones(iv);
      if (typeof st === 'number' && Number.isFinite(st) && !semis.some((x) => mod12(x) === mod12(st))) semis.push(st);
    }
    info = { intervals: semis, known: true };
  } else {
    info = { intervals: fallbackIntervals(key), known: false };
  }
  intervalCache.set(key, info);
  return info;
}

function fallbackIntervals(s: string): number[] {
  const minor = /^m(?!aj)/.test(s) || s.startsWith('-');
  let triad: number[];
  if (/dim|°|o/.test(s)) triad = [0, 3, 6];
  else if (/aug|\+/.test(s)) triad = [0, 4, 8];
  else if (/sus2/.test(s)) triad = [0, 2, 7];
  else if (/sus/.test(s)) triad = [0, 5, 7];
  else if (/^5$/.test(s)) triad = [0, 7];
  else triad = minor ? [0, 3, 7] : [0, 4, 7];
  if (/maj7|M7|Δ/.test(s)) triad.push(11);
  else if (/dim7|°7/.test(s)) triad.push(9);
  else if (/7|9|11|13/.test(s)) triad.push(10);
  if (/6/.test(s) && !/b6/.test(s)) triad.push(9);
  return triad;
}

/** Triad-level suffix: '', 'm', 'dim', 'aug', 'sus2', 'sus4' or '5'. */
export function simplifySuffix(suffix: string): string {
  const iv = chordIntervals(suffix).intervals.map(mod12);
  const has = (n: number) => iv.includes(n);
  if (has(3) && has(6) && !has(7)) return 'dim';
  if (has(3)) return 'm';
  if (has(4) && has(8) && !has(7)) return 'aug';
  if (has(4)) return '';
  if (has(2) && !has(5)) return 'sus2';
  if (has(5)) return 'sus4';
  if (has(7) && iv.length === 2) return '5';
  return '';
}

/** Diminished-family chords are spelled on the sharp side (C#dim, not Dbdim). */
function prefersSharpSide(suffix: string): boolean {
  const iv = chordIntervals(suffix).intervals.map(mod12);
  return iv.includes(3) && iv.includes(6);
}

/** Spell `semis` above a spelled root as the chord degree it is (the 3rd of D is F#, not Gb). */
function spellAbove(rootLetter: Letter, rootPc: number, semis: number, aug: boolean): string {
  const s = mod12(semis);
  const degreeSteps = [0, 1, 1, 2, 2, 3, 4, 4, aug ? 4 : 5, 5, 6, 6][s];
  const letter = LETTERS[(LETTERS.indexOf(rootLetter) + degreeSteps) % 7];
  const naturalPc = pcOf(letter)!;
  let alter = mod12(rootPc + s - naturalPc);
  if (alter > 6) alter -= 12;
  if (Math.abs(alter) > 1) return spellFallback(mod12(rootPc + s), alter > 0);
  return letter + (alter > 0 ? '#' : alter < 0 ? 'b' : '');
}

function spellFallback(pc: number, sharp: boolean): string {
  return (sharp ? ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] : ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'])[pc];
}

/** Build a symbol from parts. */
export function formatChord(root: string, suffix: string, bass: string | null): string {
  return `${root}${suffix}${bass && bass !== root ? `/${bass}` : ''}`;
}

/**
 * Transpose a chord symbol by semitones, spelling the root for `ctx` (the
 * target key) and the bass relative to the root. "N.C." stays "N.C.";
 * unparseable symbols are returned unchanged.
 */
export function transposeChord(symbol: string, semitones: number, ctx: KeyContext): string {
  if (isNoChord(symbol)) return NO_CHORD;
  const p = parseChordSymbol(symbol);
  if (!p) return symbol;
  const rootPc = mod12(p.rootPc + semitones);
  const root = spellPc(rootPc, ctx, { sharpSide: prefersSharpSide(p.suffix) });
  let bass: string | null = null;
  if (p.bassPc !== null) {
    const rl = parseNoteName(root)!;
    const aug = chordIntervals(p.suffix).intervals.map(mod12).includes(8) && !chordIntervals(p.suffix).intervals.map(mod12).includes(7);
    bass = spellAbove(rl.letter, rootPc, p.bassPc - p.rootPc, aug);
  }
  return formatChord(root, p.suffix, bass);
}

/** Respell a symbol with fixed names (used for guitar shape names: C C# D Eb E F F# G Ab A Bb B). */
export function chordWithNames(symbol: string, semitones: number, names: readonly string[]): string {
  if (isNoChord(symbol)) return NO_CHORD;
  const p = parseChordSymbol(symbol);
  if (!p) return symbol;
  const root = names[mod12(p.rootPc + semitones)];
  const bass = p.bassPc !== null ? names[mod12(p.bassPc + semitones)] : null;
  return formatChord(root, p.suffix, bass);
}

export interface ChordTones {
  rootPc: number;
  /** Chord tones as pitch classes, root first, in stacking order. */
  pcs: number[];
  /** Semitones above the root, in stacking order (may exceed 12 for 9ths etc.). */
  intervals: number[];
  bassPc: number | null;
}

export function chordTones(symbol: string): ChordTones | null {
  const p = parseChordSymbol(symbol);
  if (!p) return null;
  const { intervals } = chordIntervals(p.suffix);
  return {
    rootPc: p.rootPc,
    pcs: intervals.map((iv) => mod12(p.rootPc + iv)),
    intervals,
    bassPc: p.bassPc,
  };
}

/**
 * Pitch class of the chord's fifth as the chord spells it: perfect (C → G),
 * diminished (Bdim, F#m7b5 → F, C) or augmented (Caug, C7#5 → G#). Null for
 * N.C., unparseable symbols and chords without a fifth. Bass lines and
 * left-hand patterns use it so "root and fifth" never clashes with the chord.
 */
export function chordFifthPc(symbol: string): number | null {
  const t = chordTones(symbol);
  if (!t) return null;
  const rel = new Set(t.intervals.map(mod12));
  // A perfect fifth wins; a #11 (6) or b13 (8) next to it is an extension, not the fifth.
  const fifth = rel.has(7) ? 7 : rel.has(6) ? 6 : rel.has(8) ? 8 : null;
  return fifth === null ? null : mod12(t.rootPc + fifth);
}

/** Pretty display: "F#m7b5" → "F♯m7♭5". */
export function prettyChord(symbol: string): string {
  if (isNoChord(symbol)) return NO_CHORD;
  return symbol.replace(/([A-G])#/g, '$1♯').replace(/([A-G])b/g, '$1♭').replace(/(\d)b(\d)/g, '$1♭$2').replace(/(\d)#(\d)/g, '$1♯$2').replace(/^([A-G][♯♭]?)b(\d)/, '$1♭$2').replace(/^([A-G][♯♭]?)#(\d)/, '$1♯$2');
}
