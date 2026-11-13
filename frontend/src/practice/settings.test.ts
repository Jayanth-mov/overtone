import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, PX_PER_SEC_LIMITS, sanitizeSettings, TRIM_LIMIT_MS, usePractice } from '../state/practice';
import { TOLERANCE_CENTS } from './scoring/sing';

describe('practice settings', () => {
  it('keeps well-formed stored settings', () => {
    const saved = {
      ...DEFAULT_SETTINGS,
      micDeviceId: 'mic-1',
      midiInputId: 'keys',
      tolerance: 'strict',
      hand: 'left',
      waitMode: true,
      partLevel: { sing: 0, piano: 0.5, guitar: 1 },
      micTrimMs: 12,
      midiTrimMs: -30,
      headphonesAck: true,
      pxPerSec: { sing: 200, piano: 300, guitar: 100 },
      resultsOpen: true,
    };
    expect(sanitizeSettings(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
  });

  it('drops values an older build or a hand edit left in storage', () => {
    const s = sanitizeSettings({
      micDeviceId: 42,
      midiInputId: '',
      tolerance: 'very strict',
      hand: 'both hands',
      waitMode: 'yes',
      partLevel: { sing: 3, piano: 'loud', guitar: -1 },
      micTrimMs: 1e9,
      midiTrimMs: Number.NaN,
      pxPerSec: { sing: 5, piano: null },
      resultsOpen: 1,
    });
    // A tolerance the scorer does not know would compare every pitch against `undefined`.
    expect(TOLERANCE_CENTS[s.tolerance]).toBe(50);
    expect(s).toMatchObject({
      micDeviceId: null,
      midiInputId: 'all',
      tolerance: 'normal',
      hand: 'both',
      waitMode: false,
      partLevel: { sing: 1, piano: DEFAULT_SETTINGS.partLevel.piano, guitar: 0 },
      micTrimMs: TRIM_LIMIT_MS,
      midiTrimMs: 0,
      pxPerSec: { sing: PX_PER_SEC_LIMITS.sing[0], piano: DEFAULT_SETTINGS.pxPerSec.piano, guitar: DEFAULT_SETTINGS.pxPerSec.guitar },
      resultsOpen: false,
    });
    expect(sanitizeSettings('garbage')).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings(null)).toEqual(DEFAULT_SETTINGS);
  });

  it('validates what the panel writes, too', () => {
    usePractice.getState().setSettings({ tolerance: 'easy', micTrimMs: 20 });
    usePractice.getState().setSettings({ tolerance: 'bogus' as never, micTrimMs: 999 });
    expect(usePractice.getState().tolerance).toBe('easy');
    expect(usePractice.getState().micTrimMs).toBe(TRIM_LIMIT_MS);
    expect(JSON.parse(localStorage.getItem('overtone.practice.v1') ?? '{}').tolerance).toBe('easy');
  });
});
