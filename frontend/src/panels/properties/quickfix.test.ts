import { describe, expect, it } from 'vitest';
import { DEFAULT_OVERRIDES } from '../../score/types';
import {
  QUICK_FIX_DEFAULTS,
  editsSummary,
  isListedKey,
  keyLabel,
  nextTempoMultiplier,
  overridesChanged,
  prettyNote,
  quickFixesChanged,
  shiftDownbeat,
} from './quickfix';

describe('quick fixes', () => {
  it('halves and doubles the tempo within ½×–2×', () => {
    expect(nextTempoMultiplier(1, 0.5)).toBe(0.5);
    expect(nextTempoMultiplier(1, 2)).toBe(2);
    expect(nextTempoMultiplier(2, 0.5)).toBe(1);
    expect(nextTempoMultiplier(0.5, 0.5)).toBeNull();
    expect(nextTempoMultiplier(2, 2)).toBeNull();
  });

  it('shifts the downbeat with wrap-around', () => {
    expect(shiftDownbeat(0, 1, 4)).toBe(1);
    expect(shiftDownbeat(3, 1, 4)).toBe(0);
    expect(shiftDownbeat(0, -1, 4)).toBe(3);
    expect(shiftDownbeat(0, -1, 3)).toBe(2);
  });

  it('knows when overrides differ from the defaults', () => {
    expect(overridesChanged(DEFAULT_OVERRIDES)).toBe(false);
    expect(overridesChanged({ ...DEFAULT_OVERRIDES, key: { tonic: 'A', mode: 'minor' } })).toBe(true);
    expect(overridesChanged({ ...DEFAULT_OVERRIDES, chord_edits: [{ tick: 0, symbol: 'C' }] })).toBe(true);
  });

  it('tells the panel’s own fixes (which Reset undoes) apart from chord and lyric edits', () => {
    const chordEdited = { ...DEFAULT_OVERRIDES, chord_edits: [{ tick: 0, symbol: 'C' }], lyric_edits: [{ note_tick: 0, text: 'la' }] };
    // Only chord/lyric edits: no "Quick fixes are applied · Reset" (Reset would not touch them).
    expect(quickFixesChanged(chordEdited)).toBe(false);
    expect(editsSummary(chordEdited)).toBe('1 chord edit · 1 lyric edit');
    expect(editsSummary({ ...DEFAULT_OVERRIDES, chord_edits: [{ tick: 0, symbol: 'C' }, { tick: 480, symbol: 'G' }] })).toBe(
      '2 chord edits',
    );
    expect(editsSummary(DEFAULT_OVERRIDES)).toBe('');
    for (const fix of [{ tempo_multiplier: 2 as const }, { downbeat_shift: 1 }, { beats_per_bar: 3 }, { key: { tonic: 'D', mode: 'major' as const } }]) {
      expect(quickFixesChanged({ ...DEFAULT_OVERRIDES, ...fix })).toBe(true);
    }
    // Reset restores exactly the panel's fixes.
    const fixed = { ...chordEdited, tempo_multiplier: 2 as const, key: { tonic: 'D', mode: 'major' as const } };
    expect(quickFixesChanged(fixed)).toBe(true);
    const reset = { ...fixed, ...QUICK_FIX_DEFAULTS };
    expect(quickFixesChanged(reset)).toBe(false);
    expect(reset.chord_edits).toEqual(chordEdited.chord_edits);
  });

  it('spells keys with real accidentals', () => {
    expect(prettyNote('F#')).toBe('F♯');
    expect(prettyNote('Bb')).toBe('B♭');
    expect(prettyNote('B')).toBe('B');
    expect(keyLabel('Eb', 'major')).toBe('E♭ major');
  });

  it('knows which keys the override menu lists', () => {
    expect(isListedKey('F#', 'major')).toBe(true);
    expect(isListedKey('Gb', 'major')).toBe(false); // listed as F♯ major
    expect(isListedKey('G#', 'minor')).toBe(true);
    expect(isListedKey('Ab', 'minor')).toBe(false);
  });
});
