import { beforeEach, describe, expect, it } from 'vitest';
import { engine } from '../../audio/engine';
import { sanitize, useInterpretation } from '../../state/interpretation';

describe('interpretation settings', () => {
  beforeEach(() => {
    useInterpretation.getState().set({ linkAudio: false });
    useInterpretation.getState().set({ transpose: 0, instrument: 'voice', level: 'medium', capo: 'auto', vocalRange: null });
  });

  it('rejects malformed values (e.g. from an older build in storage)', () => {
    expect(sanitize({ instrument: 'drums' as never, level: 'hard' as never })).toEqual({});
    expect(sanitize({ transpose: 99 })).toEqual({ transpose: 12 });
    expect(sanitize({ transpose: -4.6 })).toEqual({ transpose: -5 });
    expect(sanitize({ capo: 9 })).toEqual({ capo: 7 });
    expect(sanitize({ capo: 'auto' })).toEqual({ capo: 'auto' });
    expect(sanitize({ sheetZoom: 5, chartFontSize: 3 })).toEqual({ sheetZoom: 2, chartFontSize: 11 });
    expect(sanitize({ vocalRange: { low: 70, high: 60, label: 'bad' } })).toEqual({});
    expect(sanitize({ vocalRange: null })).toEqual({ vocalRange: null });
  });

  it('persists changes for the next visit', () => {
    useInterpretation.getState().set({ instrument: 'guitar', capo: 3 });
    const saved = JSON.parse(localStorage.getItem('overtone.interpretation.v1')!);
    expect(saved).toMatchObject({ instrument: 'guitar', capo: 3 });
    expect(saved.set).toBeUndefined();
  });

  it('reset returns to the song key and the default arrangement', () => {
    const s = useInterpretation.getState();
    s.set({ instrument: 'piano', level: 'full', transpose: 4, capo: 2, simpleChords: true, sheetZoom: 1.5 });
    useInterpretation.getState().reset();
    const r = useInterpretation.getState();
    expect(r).toMatchObject({ instrument: 'piano', level: 'medium', transpose: 0, capo: 'auto', simpleChords: false, sheetZoom: 1.5 });
  });

  it('links the notation transpose to playback both ways', () => {
    const s = useInterpretation.getState();
    s.set({ linkAudio: true });
    s.set({ transpose: 3 });
    expect(engine.getState().transpose).toBe(3);
    // Unlinking hands playback back to the song key.
    s.set({ linkAudio: false });
    expect(engine.getState().transpose).toBe(0);
    // While unlinked, the notation moves alone.
    s.set({ transpose: -2 });
    expect(engine.getState().transpose).toBe(0);
    // Relinking applies the notation key to playback.
    s.set({ linkAudio: true });
    expect(engine.getState().transpose).toBe(-2);
  });
});
