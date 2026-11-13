import { describe, expect, it } from 'vitest';
import { formatTime, keyLabel, transposeKey } from './keyName';

describe('transposeKey', () => {
  it('spells the new key with the fewest accidentals', () => {
    expect(transposeKey('C', 'major', 1)).toEqual({ tonic: 'Db', mode: 'major' });
    expect(transposeKey('C', 'major', 2)).toEqual({ tonic: 'D', mode: 'major' });
    expect(transposeKey('A', 'minor', 1)).toEqual({ tonic: 'Bb', mode: 'minor' });
    expect(transposeKey('E', 'major', 3)).toEqual({ tonic: 'G', mode: 'major' });
    expect(transposeKey('D', 'major', 1)).toEqual({ tonic: 'Eb', mode: 'major' });
    expect(transposeKey('F', 'minor', -1)).toEqual({ tonic: 'E', mode: 'minor' });
  });

  it('keeps the original direction on a tie (F♯ vs G♭)', () => {
    expect(transposeKey('E', 'major', 2).tonic).toBe('F#');
    expect(transposeKey('Ab', 'major', -2).tonic).toBe('Gb');
    expect(transposeKey('G', 'major', -1).tonic).toBe('F#');
    expect(transposeKey('E', 'minor', -1).tonic).toBe('D#');
    expect(transposeKey('F', 'minor', -2).tonic).toBe('Eb');
  });

  it('octaves and zero keep the key', () => {
    expect(transposeKey('F#', 'minor', 0)).toEqual({ tonic: 'F#', mode: 'minor' });
    expect(transposeKey('Bb', 'major', 12)).toEqual({ tonic: 'Bb', mode: 'major' });
    expect(transposeKey('Bb', 'major', -12)).toEqual({ tonic: 'Bb', mode: 'major' });
  });

  it('passes through unknown tonics', () => {
    expect(transposeKey('?', 'major', 3)).toEqual({ tonic: '?', mode: 'major' });
  });
});

describe('labels', () => {
  it('uses musical accidentals', () => {
    expect(keyLabel('F#', 'minor')).toBe('F♯ minor');
    expect(keyLabel('Bb', 'major')).toBe('B♭ major');
    expect(keyLabel('B', 'major')).toBe('B major');
  });

  it('formats times', () => {
    expect(formatTime(0)).toBe('0:00.000');
    expect(formatTime(75.5)).toBe('1:15.500');
    expect(formatTime(3725.0004)).toBe('1:02:05.000');
    expect(formatTime(NaN)).toBe('0:00.000');
  });
});
