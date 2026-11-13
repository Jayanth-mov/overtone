/**
 * Shared scores and helpers for the interpretation-engine tests (not used by the app).
 */
import type { Score } from '../types';
import type { Instrument, Level } from '../../state/interpretation';
import { makeScore } from './fixtures';
// Real score-builder output for the fixtures module's ground truth (fixtures/synth_pop, fixtures/synth_waltz),
// with synthetic word-level lyrics; regenerate with the score builder when the Score contract changes.
import synthPop from './testdata/synth_pop.score.json';
import synthWaltz from './testdata/synth_waltz.score.json';
import { gridEnd } from './meter';
import type { ArrNote, Arrangement, ArrangementSettings } from './types';

export const FIXTURES: Record<string, Score> = {
  pop: makeScore({ title: 'Pop', bars: 16, seed: 1 }),
  busy: makeScore({ title: 'Busy', busy: true, triplets: true, pickup: 480, seed: 5, parts: true }),
  waltz: makeScore({ title: 'Waltz', numerator: 3, denominator: 4, tonic: 'G', progression: ['G', 'Em', 'C', 'D7'], seed: 9 }),
  compound: makeScore({ title: 'Jig', numerator: 6, denominator: 8, tonic: 'D', progression: ['D', 'A/C#', 'Bm', 'G'], seed: 4, parts: true }),
  flat: makeScore({ title: 'Flat', tonic: 'Bb', progression: ['Bb', 'Gm7', 'Ebmaj7', 'F7sus4 F7'], seed: 2, parts: true }),
  minor: makeScore({ title: 'Minor', tonic: 'E', mode: 'minor', progression: ['Em', 'C', 'G', 'B7'], centre: 60, seed: 8 }),
  eighthPickup: makeScore({ title: 'Eighth pickup', pickup: 240, busy: true, seed: 12 }),
  noMelody: makeScore({ title: 'Instrumental', noMelody: true, intro: 2 }),
  extended: makeScore({ title: 'Jazz', progression: ['Cmaj9', 'Am11', 'Dm7b5 G13', 'C6/9', 'N.C.', 'F#dim7 B7'], seed: 21, triplets: true }),
  twoFour: makeScore({ title: 'March', numerator: 2, denominator: 4, progression: ['C', 'G7'], seed: 31 }),
  fiveFour: makeScore({ title: 'Five', numerator: 5, denominator: 4, progression: ['Dm', 'Am'], tonic: 'D', mode: 'minor', seed: 13 }),
  sharpKey: makeScore({ title: 'Sharp', tonic: 'F#', progression: ['F#', 'D#m', 'B', 'C#7'], seed: 17, parts: true }),
  builtPop: synthPop as unknown as Score,
  builtWaltz: synthWaltz as unknown as Score,
};

/** Scores a real pipeline can produce but our generator would not: odd bars, overlaps, junk. */
export function edgeScores(): Record<string, Score> {
  const base = makeScore({ title: 'Edge', bars: 6, busy: true, seed: 40, parts: true });
  // Irregular last bar (3 beats), overlapping melody notes, a note past the end, zero-length notes,
  // mixed 16th/triplet positions in one beat, overlapping chords.
  const bars = base.bars.map((b) => ({ ...b }));
  bars[bars.length - 1] = { ...bars[bars.length - 1], ticks: 1440 };
  const end = gridEnd(bars);
  const melody = [
    ...base.melody.filter((n) => n.tick + n.dur <= end),
    { tick: 1920, dur: 960, midi: 70, start_s: 2, end_s: 3, cents: 0, lyric: 'over-', confidence: 0.5 },
    { tick: 2040, dur: 200, midi: 72, start_s: 2.1, end_s: 2.3, cents: 0, lyric: 'lap', confidence: 0.5 },
    { tick: 2240, dur: 160, midi: 71, start_s: 2.3, end_s: 2.5, cents: 0, lyric: null, confidence: 0.5 },
    { tick: end - 240, dur: 960, midi: 65, start_s: 9, end_s: 10, cents: 0, lyric: 'end', confidence: 0.5 },
    { tick: 3000, dur: 0, midi: 60, start_s: 3, end_s: 3, cents: 0, lyric: 'zero', confidence: 0.5 },
  ].sort((a, b) => a.tick - b.tick);
  const chords = [...base.chords, { ...base.chords[1], tick: base.chords[1].tick + 240, symbol: 'E7/G#', root: 'E', bass: 'G#', quality: '7', simple: 'E' }];
  const ragged: Score = { ...base, title: 'Ragged', bars, melody, chords: chords.filter((c) => c.tick < end).sort((a, b) => a.tick - b.tick) };
  const empty: Score = { ...base, title: 'Empty', bars: [], chords: [], melody: [], lyrics: [], sections: [], parts: {} };
  const bare: Score = { ...base, title: 'Bare', chords: [], melody: [], lyrics: [], parts: {} };
  return { ragged, empty, bare };
}

export const INSTRUMENTS: Instrument[] = ['voice', 'piano', 'guitar', 'bass'];
export const LEVELS: Level[] = ['easy', 'medium', 'full'];

export function settings(instrument: Instrument, level: Level, extra: Partial<ArrangementSettings> = {}): ArrangementSettings {
  return { instrument, level, transpose: 0, capo: 'auto', vocalRange: null, simpleChords: false, notation: 'both', ...extra };
}

/** The voices the bar writer receives: one per track, two for piano (hands). */
export function voices(arr: Arrangement): { label: string; notes: ArrNote[] }[] {
  return arr.tracks.flatMap((t) =>
    t.instrument === 'piano'
      ? [
          { label: `${t.name} R`, notes: t.notes.filter((n) => n.hand !== 'L') },
          { label: `${t.name} L`, notes: t.notes.filter((n) => n.hand === 'L') },
        ]
      : [{ label: t.name, notes: t.notes }],
  );
}
