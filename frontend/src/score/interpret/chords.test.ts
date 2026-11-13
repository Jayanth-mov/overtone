import { describe, expect, it } from 'vitest';
import {
  chordFifthPc,
  chordIntervals,
  chordTones,
  chordWithNames,
  isNoChord,
  parseChordSymbol,
  prettyChord,
  simplifySuffix,
  suffixForQuality,
  transposeChord,
} from './chords';
import { fifthsFor, keyContext } from './music';

const ctx = (tonic: string, mode: 'major' | 'minor' = 'major') => keyContext({ tonic, mode, fifths: fifthsFor(tonic, mode) });

describe('parsing', () => {
  it('splits root, suffix and bass', () => {
    expect(parseChordSymbol('F#m7b5')).toMatchObject({ root: 'F#', rootPc: 6, suffix: 'm7b5', bass: null });
    expect(parseChordSymbol('G/B')).toMatchObject({ root: 'G', suffix: '', bass: 'B', bassPc: 11 });
    expect(parseChordSymbol('Bbmaj7/D')).toMatchObject({ root: 'Bb', rootPc: 10, suffix: 'maj7', bassPc: 2 });
    expect(parseChordSymbol('C6/9')).toMatchObject({ root: 'C', suffix: '69' });
    expect(parseChordSymbol('N.C.')).toBeNull();
  });

  it('recognises no-chord markers', () => {
    for (const s of ['N', 'N.C.', 'NC', '', null]) expect(isNoChord(s)).toBe(true);
    expect(isNoChord('Am')).toBe(false);
  });

  it('maps score qualities to suffixes', () => {
    expect(suffixForQuality('min7')).toBe('m7');
    expect(suffixForQuality('hdim7')).toBe('m7b5');
    expect(suffixForQuality('maj')).toBe('');
  });
});

describe('chord tones', () => {
  it('knows common chord types through tonal', () => {
    expect(chordIntervals('m7').intervals).toEqual([0, 3, 7, 10]);
    expect(chordIntervals('maj7').intervals).toEqual([0, 4, 7, 11]);
    expect(chordIntervals('7sus4').intervals).toEqual([0, 5, 7, 10]);
    expect(chordIntervals('m7b5').intervals).toEqual([0, 3, 6, 10]);
    expect(chordIntervals('').intervals).toEqual([0, 4, 7]);
  });

  it('falls back sensibly for unknown suffixes', () => {
    const info = chordIntervals('m7(weird)');
    expect(info.intervals.slice(0, 3)).toEqual([0, 3, 7]);
  });

  it('lists pitch classes root first', () => {
    expect(chordTones('Am7')?.pcs).toEqual([9, 0, 4, 7]);
    expect(chordTones('D/F#')).toMatchObject({ rootPc: 2, bassPc: 6, pcs: [2, 6, 9] });
    expect(chordTones('N.C.')).toBeNull();
  });

  it('reduces chords to triads', () => {
    expect(simplifySuffix('m7')).toBe('m');
    expect(simplifySuffix('maj9')).toBe('');
    expect(simplifySuffix('m7b5')).toBe('dim');
    expect(simplifySuffix('7sus4')).toBe('sus4');
    expect(simplifySuffix('aug')).toBe('aug');
    expect(simplifySuffix('5')).toBe('5');
  });
});

describe('transposition', () => {
  it('spells roots for the target key', () => {
    expect(transposeChord('Am7', 2, ctx('D'))).toBe('Bm7');
    expect(transposeChord('C', 1, ctx('Db'))).toBe('Db');
    expect(transposeChord('C', 1, ctx('C#'))).toBe('C#');
    expect(transposeChord('Eb', 2, ctx('D'))).toBe('F'); // bIII of D
    expect(transposeChord('F', 2, ctx('D'))).toBe('G');
  });

  it('spells slash basses relative to the chord', () => {
    // D/F# in Bb major: the bass is the chord's third, F#, not Gb.
    expect(transposeChord('C/E', 2, ctx('Bb'))).toBe('D/F#');
    expect(transposeChord('G/B', -2, ctx('F'))).toBe('F/A');
  });

  it('spells diminished chords on the sharp side', () => {
    expect(transposeChord('C#dim7', 0, ctx('C'))).toBe('C#dim7');
    expect(transposeChord('Bdim', 2, ctx('D'))).toBe('C#dim');
  });

  it('keeps N.C. and unparseable symbols', () => {
    expect(transposeChord('N.C.', 3, ctx('C'))).toBe('N.C.');
    expect(transposeChord('???', 3, ctx('C'))).toBe('???');
  });

  it('renames shapes with fixed guitar names', () => {
    expect(chordWithNames('Bm7', -2, ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'])).toBe('Am7');
    expect(chordWithNames('Db/F', -1, ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'])).toBe('C/E');
  });

  it('prettifies accidentals for display', () => {
    expect(prettyChord('Bbm7b5')).toBe('B♭m7♭5');
    expect(prettyChord('F#/C#')).toBe('F♯/C♯');
    expect(prettyChord('Cadd9')).toBe('Cadd9');
  });
});

describe('chord fifths', () => {
  it('uses the fifth the chord actually has (perfect, diminished or augmented)', () => {
    const name = (symbol: string) => {
      const pc = chordFifthPc(symbol);
      return pc === null ? null : ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'][pc];
    };
    expect(name('C')).toBe('G');
    expect(name('Am7')).toBe('E');
    expect(name('Bdim')).toBe('F');
    expect(name('F#m7b5')).toBe('C');
    expect(name('Bdim7')).toBe('F');
    expect(name('Caug')).toBe('Ab');
    expect(name('C7#5')).toBe('Ab');
    expect(name('C7b5')).toBe('F#');
    // Extensions next to a perfect fifth are not the fifth.
    expect(name('Cmaj7#11')).toBe('G');
    expect(name('Dsus4')).toBe('A');
    // Slash chords: the fifth of the chord, not of the bass.
    expect(name('G/B')).toBe('D');
    expect(name('N.C.')).toBeNull();
  });
});
