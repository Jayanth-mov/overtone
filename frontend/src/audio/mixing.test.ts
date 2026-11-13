import { describe, expect, it } from 'vitest';
import {
  anySolo,
  dbToFaderPos,
  dbToGain,
  effectiveGains,
  exclusiveSolo,
  faderPosToDb,
  faderPosToGain,
  formatDb,
  gainToDb,
  gainToFaderPos,
  isAudible,
  parseDb,
} from './mixing';
import type { StemMix } from './types';

const NAMES = ['vocals', 'drums', 'bass', 'other'];
const mk = (p: Record<string, Partial<StemMix>>): Record<string, StemMix> =>
  Object.fromEntries(NAMES.map((n) => [n, { gain: 1, muted: false, solo: false, ...p[n] }]));

describe('mute / solo (DAW rules)', () => {
  it('without solo, everything but muted stems plays', () => {
    const s = mk({ drums: { muted: true } });
    expect(anySolo(s, NAMES)).toBe(false);
    expect(NAMES.map((n) => isAudible(s, n, NAMES))).toEqual([true, false, true, true]);
  });

  it('with solo, only soloed stems play', () => {
    const s = mk({ vocals: { solo: true }, bass: { solo: true } });
    expect(NAMES.map((n) => isAudible(s, n, NAMES))).toEqual([true, false, true, false]);
  });

  it('mute wins over solo', () => {
    const s = mk({ vocals: { solo: true, muted: true }, drums: { solo: true } });
    expect(NAMES.map((n) => isAudible(s, n, NAMES))).toEqual([false, true, false, false]);
  });

  it('effective gains combine the fader with the gate and clamp it', () => {
    const s = mk({ vocals: { gain: 0.5 }, drums: { gain: 7 }, bass: { muted: true }, other: { gain: NaN } });
    expect(effectiveGains(s, NAMES)).toEqual({ vocals: 0.5, drums: 2, bass: 0, other: 1 });
    const solo = mk({ drums: { solo: true, gain: 0.25 } });
    expect(effectiveGains(solo, NAMES)).toEqual({ vocals: 0, drums: 0.25, bass: 0, other: 0 });
  });

  it('a stem with no settings yet behaves as unity, unmuted', () => {
    expect(isAudible({}, 'piano', ['piano'])).toBe(true);
    expect(effectiveGains({}, ['piano'])).toEqual({ piano: 1 });
  });

  it('a solo on a stem that is not in the list does not silence the others', () => {
    const s = { ...mk({}), ghost: { gain: 1, muted: false, solo: true } };
    expect(anySolo(s, NAMES)).toBe(false);
  });

  it('exclusive solo solos one stem, or clears when it already is the only one', () => {
    const s = mk({ drums: { solo: true } });
    expect(exclusiveSolo(s, NAMES, 'vocals')).toEqual({
      vocals: { solo: true },
      drums: { solo: false },
      bass: { solo: false },
      other: { solo: false },
    });
    const only = mk({ vocals: { solo: true } });
    expect(Object.values(exclusiveSolo(only, NAMES, 'vocals')).every((p) => p.solo === false)).toBe(true);
  });
});

describe('dB and fader taper', () => {
  it('converts gain and dB', () => {
    expect(gainToDb(1)).toBe(0);
    expect(gainToDb(0)).toBe(-Infinity);
    expect(dbToGain(-Infinity)).toBe(0);
    expect(dbToGain(6)).toBeCloseTo(1.9953, 4);
    expect(gainToDb(dbToGain(-12.5))).toBeCloseTo(-12.5, 9);
  });

  it('maps the fader like a console: −∞ at the bottom, 0 dB at 80 %, +6 dB at the top', () => {
    expect(faderPosToDb(0)).toBe(-Infinity);
    expect(faderPosToDb(0.8)).toBeCloseTo(0, 12);
    expect(faderPosToDb(1)).toBe(6);
    expect(faderPosToGain(0.8)).toBeCloseTo(1, 12);
    expect(gainToFaderPos(1)).toBeCloseTo(0.8, 12);
    expect(gainToFaderPos(0)).toBe(0);
    expect(gainToFaderPos(4)).toBe(1);
  });

  it('is monotonic and round-trips', () => {
    let prev = -Infinity;
    for (let i = 1; i <= 100; i++) {
      const p = i / 100;
      const db = faderPosToDb(p);
      expect(db).toBeGreaterThanOrEqual(prev);
      prev = db;
      if (Number.isFinite(db)) expect(dbToFaderPos(db)).toBeCloseTo(p, 9);
    }
  });

  it('parses typed dB values', () => {
    expect(parseDb('-6')).toBe(-6);
    expect(parseDb(' +3.5 dB ')).toBe(3.5);
    expect(parseDb('-4,5')).toBe(-4.5);
    expect(parseDb('-6dB')).toBe(-6);
    expect(parseDb('.5')).toBe(0.5);
    expect(parseDb('-inf')).toBe(-Infinity);
    expect(parseDb('-∞')).toBe(-Infinity);
    expect(parseDb('')).toBeNull();
    expect(parseDb('abc')).toBeNull();
    expect(parseDb('1e400')).toBeNull();
    expect(parseDb('-')).toBeNull();
  });

  it('formats dB values', () => {
    expect(formatDb(0)).toBe('+0.0');
    expect(formatDb(-0.04)).toBe('+0.0');
    expect(formatDb(-3.46)).toBe('-3.5');
    expect(formatDb(5.97)).toBe('+6.0');
    expect(formatDb(-Infinity)).toBe('-∞');
    expect(formatDb(-130)).toBe('-∞');
  });
});
