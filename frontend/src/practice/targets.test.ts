import { describe, expect, it } from 'vitest';
import { arrange, type Arrangement, type ArrTrack } from '../score/interpret';
import { demoScore, fixtureScore } from './dev/fixtures';
import {
  arrangementSettings,
  buildChordTargets,
  buildPianoTargets,
  buildSingTargets,
  modeForInstrument,
  pickVocalTrack,
  sectionIndexAt,
  sectionSpans,
} from './targets';

const score = fixtureScore({
  bpm: 120,
  bars: 4,
  chords: ['C', 'Am', 'N.C.', 'G'],
  melody: [
    { beat: 0, beats: 1, midi: 60, lyric: 'Hel-', confidence: 0.9 },
    { beat: 1, beats: 1, midi: 62, lyric: 'lo', confidence: 0.1 },
    { beat: 2, beats: 2, midi: 64, lyric: 'there', confidence: 0.8 },
  ],
  sections: [
    { label: 'Verse', startBar: 0, endBar: 2 },
    { label: 'Chorus', startBar: 2, endBar: 4 },
  ],
});

function arrangement(tracks: ArrTrack[], chords: Arrangement['chords'] = []): Arrangement {
  return {
    settings: { instrument: 'voice', level: 'full', transpose: 0, capo: 0, vocalRange: null, simpleChords: false },
    semitones: 0,
    key: score.key,
    timeSignature: score.time_signature,
    bars: score.bars,
    tracks,
    chords,
    warnings: [],
  };
}

const note = (start: number, end: number, midi: number, extra: Partial<ArrTrack['notes'][number]> = {}) => ({
  tick: Math.round(start * 960),
  dur: Math.round((end - start) * 960),
  midi,
  start_s: start,
  end_s: end,
  velocity: 80,
  ...extra,
});

describe('practice targets', () => {
  it('maps instruments to modes', () => {
    expect(modeForInstrument('voice')).toBe('sing');
    expect(modeForInstrument('piano')).toBe('piano');
    expect(modeForInstrument('guitar')).toBe('guitar');
    expect(modeForInstrument('bass')).toBeNull();
  });

  it('picks the sung line and marks low-confidence notes unscored', () => {
    const melody: ArrTrack = {
      id: 'melody',
      name: 'Melody',
      instrument: 'voice',
      clef: 'treble',
      staff: 'standard',
      role: 'melody',
      notes: score.melody.map((m) => note(m.start_s, m.end_s, m.midi, { lyric: m.lyric })),
    };
    const chordsTrack: ArrTrack = { ...melody, id: 'chords', name: 'Chords', role: 'chords', notes: [note(0, 2, 48)] };
    const arr = arrangement([chordsTrack, melody]);
    expect(pickVocalTrack(arr)?.id).toBe('melody');
    const t = buildSingTargets(arr, score);
    expect(t.map((x) => x.midi)).toEqual([60, 62, 64]);
    expect(t.map((x) => x.scored)).toEqual([true, false, true]);
    expect(t[0].lyric).toBe('Hel-');
  });

  it('never lets sung targets overlap and falls back to ticks for missing times', () => {
    const track: ArrTrack = {
      id: 'v',
      name: 'Voice',
      instrument: 'voice',
      clef: 'treble',
      staff: 'standard',
      notes: [note(0, 0.8, 60), note(0.5, 1.0, 62), { ...note(1.0, 1.5, 64), start_s: Number.NaN, end_s: Number.NaN, tick: 960, dur: 480 }],
    };
    const t = buildSingTargets(arrangement([track]), score);
    expect(t[0].end).toBeCloseTo(0.5, 9);
    expect(t[2].start).toBeCloseTo(1.0, 6); // tick 960 at 120 BPM
    expect(t[2].end).toBeCloseTo(1.5, 6); // 480 ticks = one beat
  });

  it('splits piano notes by hand and filters by the practiced hand', () => {
    const piano: ArrTrack = {
      id: 'piano',
      name: 'Piano',
      instrument: 'piano',
      clef: 'treble',
      staff: 'standard',
      notes: [note(0, 1, 72, { hand: 'R' }), note(0, 1, 48, { hand: 'L' }), note(0, 1, 48, { hand: 'L' }), note(1, 2, 67)],
    };
    const both = buildPianoTargets(arrangement([piano]), score, 'both');
    expect(both).toHaveLength(3); // duplicate dropped
    expect(both.map((t) => t.hand)).toEqual(['L', 'R', 'R']); // un-annotated note → right (as the Sheet draws it)
    const left = buildPianoTargets(arrangement([piano]), score, 'left');
    expect(left.filter((t) => t.scored).map((t) => t.midi)).toEqual([48]);
    expect(left.filter((t) => !t.scored)).toHaveLength(2);
  });

  it('checks the sounding chord, prefers the arrangement pitch classes, skips N.C. and blips', () => {
    const chords: Arrangement['chords'] = [
      { tick: 0, dur: 1920, start_s: 0, end_s: 2, symbol: 'C', shape: 'A', pcs: [0, 4, 7] },
      { tick: 1920, dur: 1920, start_s: 2, end_s: 4, symbol: 'Am', shape: 'F#m' },
      { tick: 3840, dur: 1920, start_s: 4, end_s: 6, symbol: 'N.C.', shape: 'N.C.', pcs: [] },
      { tick: 5760, dur: 240, start_s: 6, end_s: 6.25, symbol: 'G', shape: 'E' },
    ];
    const t = buildChordTargets(arrangement([], chords), score);
    expect(t.map((x) => [x.symbol, x.shape, x.scored])).toEqual([
      ['C', 'A', true],
      ['Am', 'F#m', true],
      ['N.C.', 'N.C.', false],
      ['G', 'E', false],
    ]);
    expect(t[0].pcs).toEqual([0, 4, 7]);
    expect(t[0].root).toBe(0);
    expect(t[1].pcs).toEqual([0, 4, 9]);
    expect(t[1].root).toBe(9);
  });

  it('lists sections and finds the one containing a time', () => {
    const spans = sectionSpans(score);
    expect(spans.map((s) => s.label)).toEqual(['Verse', 'Chorus']);
    expect(sectionIndexAt(spans, 0)).toBe(0);
    expect(sectionIndexAt(spans, 4.1)).toBe(1);
    expect(sectionIndexAt(spans, -1)).toBe(0);
    expect(sectionSpans({ ...score, sections: [] })).toEqual([{ index: 0, label: 'Whole song', start: 0, end: score.duration_s }]);
  });
});

describe('targets from the real arrange() (contract with the interpretation engine)', () => {
  const demo = demoScore();
  const settings = { level: 'full' as const, transpose: 0, capo: 0 as number | 'auto', vocalRange: null, simpleChords: false };

  it('sings the melody notes with their lyrics and performed times', () => {
    const arr = arrange(demo, arrangementSettings(settings, 'voice'));
    const t = buildSingTargets(arr, demo);
    expect(t.length).toBe(demo.melody.length);
    expect(t[0].start).toBeCloseTo(demo.melody[0].start_s, 6);
    expect(t.some((x) => x.lyric)).toBe(true);
  });

  it('plays piano notes in both hands', () => {
    const arr = arrange(demo, arrangementSettings(settings, 'piano'));
    const t = buildPianoTargets(arr, demo, 'both');
    expect(t.length).toBeGreaterThan(demo.melody.length);
    expect(new Set(t.map((x) => x.hand))).toEqual(new Set(['L', 'R']));
  });

  it('strums the chart chords with pitch classes and roots', () => {
    const arr = arrange(demo, arrangementSettings({ ...settings, level: 'medium' }, 'guitar'));
    const t = buildChordTargets(arr, demo);
    expect(t.length).toBeGreaterThan(0);
    for (const c of t.filter((x) => x.scored)) {
      expect(c.pcs.length).toBeGreaterThanOrEqual(3);
      expect(c.pcs).toContain(c.root);
    }
  });
});

describe('transcription confidence', () => {
  it('comes with the arranged melody notes, through simplification and transposition', () => {
    for (const level of ['easy', 'medium', 'full'] as const) {
      const arr = arrange(score, arrangementSettings({ level, transpose: 3, capo: 0, vocalRange: null, simpleChords: false }, 'voice'));
      expect(pickVocalTrack(arr)!.notes.map((n) => n.confidence)).toEqual([0.9, 0.1, 0.8]);
      expect(buildSingTargets(arr, score).map((t) => t.scored)).toEqual([true, false, true]);
    }
  });

  it("prefers the note's own confidence and falls back to the score melody by start time", () => {
    const track: ArrTrack = {
      id: 'voice',
      name: 'Voice',
      instrument: 'voice',
      clef: 'treble',
      staff: 'standard',
      role: 'melody',
      // Note 1 starts with the melody's confident first note but says it is unsure itself;
      // note 2 has no confidence of its own (matched to the unsure 0.1 melody note).
      notes: score.melody.map((m, i) => note(m.start_s, m.end_s, m.midi, i === 0 ? { confidence: 0.2 } : {})),
    };
    expect(buildSingTargets(arrangement([track]), score).map((t) => t.scored)).toEqual([false, false, true]);
  });
});
