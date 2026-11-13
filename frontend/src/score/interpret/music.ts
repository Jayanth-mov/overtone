/**
 * Pitch, key and spelling helpers for the interpretation engine.
 *
 * Everything here is pure and works on MIDI numbers and pitch classes
 * (0 = C … 11 = B). Spelling is key-aware: a pitch class is named after the
 * scale degree it plays in the key (so B♭ in F major, A♯ as the raised 6th of
 * C♯ minor), never by a fixed sharp/flat table.
 */
import type { Mode, ScoreKey } from '../types';

export const LETTERS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'] as const;
export type Letter = (typeof LETTERS)[number];
const LETTER_PC: Record<Letter, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

/** Major-key tonic for each key signature (number of fifths, -7..7). */
const MAJOR_BY_FIFTHS: Record<number, string> = {
  [-7]: 'Cb', [-6]: 'Gb', [-5]: 'Db', [-4]: 'Ab', [-3]: 'Eb', [-2]: 'Bb', [-1]: 'F',
  0: 'C', 1: 'G', 2: 'D', 3: 'A', 4: 'E', 5: 'B', 6: 'F#', 7: 'C#',
};
/** Minor-key tonic for each key signature. */
const MINOR_BY_FIFTHS: Record<number, string> = {
  [-7]: 'Ab', [-6]: 'Eb', [-5]: 'Bb', [-4]: 'F', [-3]: 'C', [-2]: 'G', [-1]: 'D',
  0: 'A', 1: 'E', 2: 'B', 3: 'F#', 4: 'C#', 5: 'G#', 6: 'D#', 7: 'A#',
};

export function mod12(n: number): number {
  return ((n % 12) + 12) % 12;
}

/** Parse a note name ("C", "F#", "Bb", "Ebb", "E#", with optional octave) into letter + alteration. */
export function parseNoteName(name: string): { letter: Letter; alter: number; octave: number | null } | null {
  const m = /^\s*([A-Ga-g])((?:#|b|♯|♭|x|s|es|is)*)(-?\d+)?\s*$/.exec(name);
  if (!m) return null;
  const letter = m[1].toUpperCase() as Letter;
  let alter = 0;
  const acc = m[2].replace(/♯/g, '#').replace(/♭/g, 'b');
  for (const ch of acc) {
    if (ch === '#') alter += 1;
    else if (ch === 'x') alter += 2;
    else if (ch === 'b') alter -= 1;
  }
  return { letter, alter, octave: m[3] !== undefined ? Number(m[3]) : null };
}

/** Pitch class of a note name, or null when it cannot be parsed. */
export function pcOf(name: string | null | undefined): number | null {
  if (!name) return null;
  const p = parseNoteName(name);
  return p ? mod12(LETTER_PC[p.letter] + p.alter) : null;
}

export interface KeyContext {
  /** Tonic pitch class. */
  tonicPc: number;
  /** Tonic letter (decides the spelling of every scale degree). */
  tonicLetter: Letter;
  mode: Mode;
  /** Key signature, -7..7. */
  fifths: number;
}

/** Tonic name for a key signature + mode. */
export function tonicForFifths(fifths: number, mode: Mode): string {
  const f = Math.max(-7, Math.min(7, Math.round(fifths)));
  return mode === 'minor' ? MINOR_BY_FIFTHS[f] : MAJOR_BY_FIFTHS[f];
}

/**
 * Key signature for a tonic + mode. Unknown or theoretical spellings (e.g.
 * "G#" major) fall back to the enharmonic key with the fewest accidentals.
 */
export function fifthsFor(tonic: string, mode: Mode): number {
  const table = mode === 'minor' ? MINOR_BY_FIFTHS : MAJOR_BY_FIFTHS;
  const want = parseNoteName(tonic);
  if (want) {
    for (const [f, name] of Object.entries(table)) {
      const p = parseNoteName(name)!;
      if (p.letter === want.letter && p.alter === want.alter) return Number(f);
    }
  }
  const pc = pcOf(tonic) ?? 0;
  return bestFifthsForPc(pc, mode, 0);
}

/** The key signature for a tonic pitch class with the fewest accidentals (ties broken by `preferSign`). */
export function bestFifthsForPc(pc: number, mode: Mode, preferSign: number): number {
  const table = mode === 'minor' ? MINOR_BY_FIFTHS : MAJOR_BY_FIFTHS;
  let best: number | null = null;
  for (let f = -7; f <= 7; f++) {
    if (pcOf(table[f]) !== pc) continue;
    if (best === null) {
      best = f;
      continue;
    }
    const a = Math.abs(f);
    const b = Math.abs(best);
    if (a < b) best = f;
    else if (a === b && Math.sign(f) === (preferSign >= 0 ? 1 : -1)) best = f;
  }
  return best ?? 0;
}

export function keyContext(key: Pick<ScoreKey, 'tonic' | 'mode' | 'fifths'>): KeyContext {
  // Trust the tonic spelling when it parses; it is what the score builder chose.
  const parsed = parseNoteName(key.tonic);
  if (parsed) {
    return {
      tonicPc: mod12(LETTER_PC[parsed.letter] + parsed.alter),
      tonicLetter: parsed.letter,
      mode: key.mode,
      fifths: Number.isFinite(key.fifths) ? key.fifths : fifthsFor(key.tonic, key.mode),
    };
  }
  const tonic = tonicForFifths(key.fifths ?? 0, key.mode);
  const p = parseNoteName(tonic)!;
  return { tonicPc: mod12(LETTER_PC[p.letter] + p.alter), tonicLetter: p.letter, mode: key.mode, fifths: key.fifths ?? 0 };
}

/**
 * Transpose a key by semitones and respell it with the fewest accidentals
 * (F♯ vs G♭ ties keep the direction of the original key signature).
 */
export function transposeKey(key: ScoreKey, semitones: number): ScoreKey {
  const n = Math.round(semitones);
  if (mod12(n) === 0) return { ...key };
  const ctx = keyContext(key);
  const pc = mod12(ctx.tonicPc + n);
  const preferSign = ctx.fifths !== 0 ? Math.sign(ctx.fifths) : key.mode === 'minor' ? -1 : 1;
  const fifths = bestFifthsForPc(pc, key.mode, preferSign);
  return { ...key, tonic: tonicForFifths(fifths, key.mode), fifths };
}

/** "E major", "F# minor". */
export function keyName(key: Pick<ScoreKey, 'tonic' | 'mode'>): string {
  return `${prettyAccidentals(key.tonic)} ${key.mode}`;
}

/** Short key label: "E", "F#m". */
export function keyShortName(key: Pick<ScoreKey, 'tonic' | 'mode'>): string {
  return `${prettyAccidentals(key.tonic)}${key.mode === 'minor' ? 'm' : ''}`;
}

/** Replace ASCII accidentals with the musical glyphs for display. */
export function prettyAccidentals(s: string): string {
  return s.replace(/([A-G])bb/g, '$1𝄫').replace(/([A-G])##/g, '$1𝄪').replace(/([A-G])b/g, '$1♭').replace(/([A-G])#/g, '$1♯');
}

// Scale degree (1-based) plus the "side" each chromatic pitch class is
// spelled on. Indexed by semitones above the tonic.
type Degree = number;
const MAJOR_DEGREES_FLAT: Degree[] = [1, 2, 2, 3, 3, 4, 4, 5, 6, 6, 7, 7]; // b2 b3 #4 b6 b7
const MAJOR_DEGREES_SHARP: Degree[] = [1, 1, 2, 2, 3, 4, 4, 5, 5, 6, 6, 7]; // #1 #2 #4 #5 #6
const MINOR_DEGREES: Degree[] = [1, 2, 2, 3, 3, 4, 4, 5, 6, 6, 7, 7]; // b2 #3 #4 #6 #7
const MINOR_DEGREES_SHARP: Degree[] = [1, 1, 2, 3, 3, 4, 4, 5, 6, 6, 7, 7]; // #1 instead of b2

function spellWithDegrees(pc: number, ctx: KeyContext, table: Degree[]): { letter: Letter; alter: number } {
  const rel = mod12(pc - ctx.tonicPc);
  const degree = table[rel];
  const letterIdx = (LETTERS.indexOf(ctx.tonicLetter) + degree - 1) % 7;
  const letter = LETTERS[letterIdx];
  let alter = mod12(pc - LETTER_PC[letter]);
  if (alter > 6) alter -= 12;
  return { letter, alter };
}

export interface SpellOptions {
  /** Spell chromatic notes on the sharp side (raised degrees), e.g. for leading-tone chords. */
  sharpSide?: boolean;
}

/** Name of a pitch class in a key ("F#", "Bb", "E#" when it is the raised 7th of F# minor). */
export function spellPc(pc: number, ctx: KeyContext, opts: SpellOptions = {}): string {
  const p = mod12(pc);
  const primary =
    ctx.mode === 'minor'
      ? spellWithDegrees(p, ctx, opts.sharpSide ? MINOR_DEGREES_SHARP : MINOR_DEGREES)
      : spellWithDegrees(p, ctx, opts.sharpSide ? MAJOR_DEGREES_SHARP : MAJOR_DEGREES_FLAT);
  if (Math.abs(primary.alter) <= 1) return primary.letter + accidental(primary.alter);
  // A double accidental: fall back to the simplest enharmonic name.
  return simpleName(p, ctx.fifths < 0 ? 'flat' : 'sharp');
}

/** Name of a pitch class without a key: sharps or flats as requested. */
export function simpleName(pc: number, side: 'sharp' | 'flat'): string {
  const sharps = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const flats = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
  return (side === 'sharp' ? sharps : flats)[mod12(pc)];
}

function accidental(alter: number): string {
  if (alter === 0) return '';
  return alter > 0 ? '#'.repeat(alter) : 'b'.repeat(-alter);
}

/**
 * Spelled pitch with octave, in scientific notation (C4 = MIDI 60), e.g.
 * "F#4", "Bb3", "Cb5" (= MIDI 71). The octave follows the letter, as in
 * notation software.
 */
export function spellMidi(midi: number, ctx: KeyContext, opts: SpellOptions = {}): { letter: Letter; alter: number; octave: number; name: string } {
  const name = spellPc(mod12(midi), ctx, opts);
  const p = parseNoteName(name)!;
  const octave = Math.floor((midi - p.alter) / 12) - 1;
  return { letter: p.letter, alter: p.alter, octave, name: `${name}${octave}` };
}

/** MIDI number from a spelled note with octave ("Cb4" = 59). */
export function midiOf(name: string): number | null {
  const p = parseNoteName(name);
  if (!p || p.octave === null) return null;
  return (p.octave + 1) * 12 + LETTER_PC[p.letter] + p.alter;
}

/** Plain name with octave for a MIDI number using sharps ("C#4"). */
export function midiName(midi: number): string {
  return `${simpleName(mod12(midi), 'sharp')}${Math.floor(midi / 12) - 1}`;
}

/** alphaTex key-signature identifier: "f#minor", "ebmajor". */
export function alphaTexKeySignature(key: Pick<ScoreKey, 'fifths' | 'mode'>): string {
  const f = Math.max(-7, Math.min(7, Math.round(key.fifths)));
  return `${tonicForFifths(f, key.mode).toLowerCase()}${key.mode}`;
}

/** Shift that brings `value` into [lo, hi) in octave steps (0 when it already is). */
export function octaveShiftInto(value: number, lo: number, hi: number): number {
  let shift = 0;
  while (value + shift < lo) shift += 12;
  while (value + shift >= hi && value + shift - 12 >= lo) shift -= 12;
  return shift;
}

/** Median of a numeric list (0 for an empty list). */
export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Duration-weighted quantile of pitches (q in 0..1). */
export function weightedQuantile(items: { value: number; weight: number }[], q: number): number {
  if (items.length === 0) return 0;
  const s = [...items].sort((a, b) => a.value - b.value);
  const total = s.reduce((acc, it) => acc + Math.max(0, it.weight), 0);
  if (total <= 0) return s[Math.min(s.length - 1, Math.floor(q * s.length))].value;
  let acc = 0;
  for (const it of s) {
    acc += Math.max(0, it.weight);
    if (acc >= q * total) return it.value;
  }
  return s[s.length - 1].value;
}
