import { describe, expect, it } from 'vitest';
import {
  alphaTexKeySignature,
  fifthsFor,
  keyContext,
  keyName,
  midiOf,
  octaveShiftInto,
  pcOf,
  spellMidi,
  spellPc,
  transposeKey,
} from './music';
import type { ScoreKey } from '../types';

const key = (tonic: string, mode: 'major' | 'minor' = 'major'): ScoreKey => ({ tonic, mode, fifths: fifthsFor(tonic, mode), confidence: 1 });

describe('pitch classes and key signatures', () => {
  it('parses note names with accidentals', () => {
    expect(pcOf('C')).toBe(0);
    expect(pcOf('F#')).toBe(6);
    expect(pcOf('Gb')).toBe(6);
    expect(pcOf('Cb')).toBe(11);
    expect(pcOf('E#')).toBe(5);
    expect(pcOf('Bbb')).toBe(9);
    expect(pcOf('H')).toBeNull();
  });

  it('knows key signatures for major and minor keys', () => {
    expect(fifthsFor('C', 'major')).toBe(0);
    expect(fifthsFor('A', 'minor')).toBe(0);
    expect(fifthsFor('E', 'major')).toBe(4);
    expect(fifthsFor('Bb', 'major')).toBe(-2);
    expect(fifthsFor('F#', 'minor')).toBe(3);
    expect(fifthsFor('Eb', 'minor')).toBe(-6);
    // A theoretical key falls back to its simplest enharmonic.
    expect(fifthsFor('G#', 'major')).toBe(-4); // Ab major
  });

  it('writes alphaTex key-signature names', () => {
    expect(alphaTexKeySignature(key('D'))).toBe('dmajor');
    expect(alphaTexKeySignature(key('F#', 'minor'))).toBe('f#minor');
    expect(alphaTexKeySignature(key('Eb'))).toBe('ebmajor');
    expect(alphaTexKeySignature({ fifths: -6, mode: 'minor' })).toBe('ebminor');
  });
});

describe('transposeKey', () => {
  it('moves the tonic and picks the simplest spelling', () => {
    expect(transposeKey(key('C'), 2)).toMatchObject({ tonic: 'D', fifths: 2 });
    expect(transposeKey(key('C'), 1)).toMatchObject({ tonic: 'Db', fifths: -5 });
    expect(transposeKey(key('C'), -1)).toMatchObject({ tonic: 'B', fifths: 5 });
    expect(transposeKey(key('A', 'minor'), 1)).toMatchObject({ tonic: 'Bb', mode: 'minor', fifths: -5 });
    expect(transposeKey(key('E'), 5)).toMatchObject({ tonic: 'A', fifths: 3 });
    expect(transposeKey(key('G'), -12)).toMatchObject({ tonic: 'G', fifths: 1 });
  });

  it('keeps the direction of the original key on F#/Gb ties', () => {
    expect(transposeKey(key('E'), 2).tonic).toBe('F#');
    expect(transposeKey(key('Ab'), -2).tonic).toBe('Gb');
  });

  it('leaves the key untouched for whole octaves', () => {
    expect(transposeKey(key('C#'), 12)).toMatchObject({ tonic: 'C#', fifths: 7 });
  });

  it('names keys for display', () => {
    expect(keyName(key('F#', 'minor'))).toBe('F♯ minor');
    expect(keyName(key('Bb'))).toBe('B♭ major');
  });
});

describe('spelling', () => {
  it('spells diatonic and chromatic notes by scale degree', () => {
    const c = keyContext(key('C'));
    expect([1, 3, 6, 8, 10].map((pc) => spellPc(pc, c))).toEqual(['Db', 'Eb', 'F#', 'Ab', 'Bb']);
    expect([1, 3, 8].map((pc) => spellPc(pc, c, { sharpSide: true }))).toEqual(['C#', 'D#', 'G#']);
    const f = keyContext(key('F'));
    expect(spellPc(10, f)).toBe('Bb');
    const db = keyContext(key('Db'));
    expect([1, 3, 5, 6, 8, 10, 0].map((pc) => spellPc(pc, db))).toEqual(['Db', 'Eb', 'F', 'Gb', 'Ab', 'Bb', 'C']);
  });

  it('spells the raised 6th and 7th of minor keys with sharps', () => {
    const a = keyContext(key('A', 'minor'));
    expect(spellPc(8, a)).toBe('G#');
    expect(spellPc(6, a)).toBe('F#');
    const fs = keyContext(key('F#', 'minor'));
    expect(spellPc(5, fs)).toBe('E#');
  });

  it('avoids double accidentals', () => {
    const cs = keyContext(key('C#'));
    expect(spellPc(7, cs)).toBe('G'); // #4 of C# would be F##
  });

  it('spells MIDI notes with the octave following the letter', () => {
    const cb = keyContext(key('Gb'));
    expect(spellMidi(59, cb).name).toBe('Cb4'); // B3 spelled as Cb4
    expect(spellMidi(66, keyContext(key('D'))).name).toBe('F#4');
    expect(midiOf('Cb4')).toBe(59);
    expect(midiOf('B#3')).toBe(60);
    expect(midiOf('A4')).toBe(69);
  });

  it('shifts by octaves into a window', () => {
    expect(octaveShiftInto(50, 60, 72)).toBe(12);
    expect(octaveShiftInto(80, 60, 72)).toBe(-12);
    expect(octaveShiftInto(65, 60, 72)).toBe(0);
  });
});
