/**
 * Arrangement contract (docs/spec.md §8).
 *
 * `arrange(score, settings)` turns the smart lead sheet into what one player
 * reads and plays: one or more tracks of notes on the score's own bar grid,
 * chord symbols (transposed, capo-aware), and lyrics. The Sheet panel renders
 * it; practice mode uses the same notes as its targets, so what you see is what
 * you are scored on.
 *
 * Owner: sheet/interpretation module. Practice mode consumes it.
 *
 * Guarantees of every Arrangement:
 *   - notes are on the score's tick grid (PPQ 480) and inside its bars;
 *   - within one track (and one piano hand) notes form a single homophonic
 *     voice: notes that start together end together and nothing overlaps a
 *     later onset (so `toAlphaTex` can write them bar by bar);
 *   - fretted notes carry `string`/`fret` whenever the note is playable;
 *   - `warnings` lists every level limit the arrangement could not meet.
 */
import type { Bar, ScoreKey, Section, TimeSignature } from '../types';
import type { Instrument, Level, NotationStyle, VocalRange } from '../../state/interpretation';

export interface ArrangementSettings {
  instrument: Instrument;
  level: Level;
  /** Semitones applied on top of the song's key. */
  transpose: number;
  /** Guitar capo fret or 'auto'. Ignored for other instruments. */
  capo: number | 'auto';
  /**
   * When set (voice only), the vocal line is moved by whole octaves into this
   * range. Key changes for a range are chosen with `fitToRange()` and applied
   * through `transpose` (the "Fit to my range" button), so the key shown and
   * the playback transposition stay in step.
   */
  vocalRange: VocalRange | null;
  simpleChords: boolean;
  /** Fretted instruments: standard notation, tab, or both. Defaults to 'both'. Voice and piano always use standard notation. */
  notation?: NotationStyle;
}

export type Clef = 'treble' | 'bass' | 'treble8vb';

export interface ArrNote {
  /** Ticks on the score's grid (same PPQ and bars as the Score). */
  tick: number;
  dur: number;
  /** Sounding pitch after transposition. */
  midi: number;
  /** Performed time of the original note, in song seconds (for practice timing). */
  start_s: number;
  end_s: number;
  velocity: number;
  /** Lyric syllable for vocal lines ("-" suffix = word continues, "_" = held). */
  lyric?: string | null;
  /** Guitar/bass tab position: string 1 = highest string; fret counted from the capo. */
  string?: number;
  fret?: number;
  /** Piano hand. */
  hand?: 'L' | 'R';
  /**
   * Transcription confidence 0..1 of the score melody note this note comes from
   * (melody-derived notes only; practice mode does not score unsure notes).
   */
  confidence?: number;
}

export interface ArrTrack {
  id: string;
  name: string;
  instrument: Instrument;
  /** Clef of the (first) staff. Piano tracks have a second, bass-clef staff for hand 'L'. */
  clef: Clef;
  /** Show this track as standard notation, tablature, or both. */
  staff: 'standard' | 'tab' | 'both';
  notes: ArrNote[];
  /** Fretted instruments: open-string MIDI pitches, string 1 (highest) first. */
  tuning?: number[];
  /** Fretted instruments: capo fret actually used. */
  capo?: number;
  /**
   * What the track is: the sung/played melody (carries lyrics), a chord
   * accompaniment (strums), or a played part. Default 'part'.
   */
  role?: 'melody' | 'chords' | 'part';
  /** 'slash' draws the standard staff as rhythm slashes (strum charts). Default 'notes'. */
  display?: 'notes' | 'slash';
}

/** A guitar chord shape (from chords-db), as fingered with the capo on. */
export interface ChordDiagram {
  /** Frets per string, string 1 (high e) first; -1 = muted, 0 = open; counted from the capo. */
  frets: number[];
  /** Finger per string (same order); 0 = none. */
  fingers: number[];
  /** First fret of the diagram window (1 = the nut). */
  baseFret: number;
  /** Frets that carry a barre. */
  barres: number[];
  /** Lower is easier (open chords ≈ 0.5–1.5, barre chords ≈ 4–5). */
  difficulty: number;
}

export interface ArrChord {
  tick: number;
  dur: number;
  start_s: number;
  end_s: number;
  /** Sounding chord symbol after transposition, e.g. "Bm7". "N.C." = no chord. */
  symbol: string;
  /** For guitar with a capo: the shape the player fingers, e.g. "Am" (capo 2 → sounds Bm). */
  shape: string;
  /** Sounding pitch classes, root first (empty for N.C.). */
  pcs?: number[];
  /** Guitar: the shape's diagram (null when no shape is known). */
  diagram?: ChordDiagram | null;
}

export interface CapoChoice {
  fret: number;
  /** True when the fret was chosen by the capo search ('auto'). */
  auto: boolean;
  /** Weighted shape difficulty for capo frets 0..7 (lower is easier). */
  costs: number[];
}

export interface Arrangement {
  /** Settings with 'auto' resolved (capo is a number here). */
  settings: Omit<ArrangementSettings, 'capo'> & { capo: number };
  /** Total semitones applied to the original (transpose + vocal-range fit). */
  semitones: number;
  key: ScoreKey;
  timeSignature: TimeSignature;
  bars: Bar[];
  tracks: ArrTrack[];
  chords: ArrChord[];
  warnings: string[];
  /** Song title and display tempo, for the sheet header. */
  title?: string;
  tempoBpm?: number;
  /** The score's sections (bar ranges), for rehearsal marks. */
  sections?: Section[];
  /** Guitar: how the capo was chosen. Null for other instruments. */
  capo?: CapoChoice | null;
  /** Octave shift applied to the melody on top of `settings.transpose` (part of `semitones`). */
  octaveShift?: number;
  /** Lowest/highest note of the melody line after all shifts, or null without a melody. */
  melodyRange?: { low: number; high: number } | null;
}
