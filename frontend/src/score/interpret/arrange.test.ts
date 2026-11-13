import { describe, expect, it } from 'vitest';
import { VOCAL_RANGES } from '../../state/interpretation';
import { arrange } from './arrange';
import { barSums, writeBars } from './barwriter';
import { chordFifthPc, chordTones, parseChordSymbol } from './chords';
import { makeScore } from './fixtures';
import { BASS_TUNING, GUITAR_TUNING } from './guitar';
import { gridEnd, meterOf, virtualStart, barIndexAt } from './meter';
import { validateTrack } from './levels';
import { mod12 } from './music';
import type { ArrNote, Arrangement } from './types';
import { FIXTURES, INSTRUMENTS, LEVELS, edgeScores, settings, voices } from './testkit';
import { fitToRange } from './voice';

function expectHomophonic(notes: ArrNote[], label: string) {
  const byTick = new Map<number, ArrNote[]>();
  for (const n of notes) byTick.set(n.tick, [...(byTick.get(n.tick) ?? []), n]);
  const ticks = [...byTick.keys()].sort((a, b) => a - b);
  ticks.forEach((t, i) => {
    const group = byTick.get(t)!;
    expect(new Set(group.map((g) => g.dur)).size, `${label}: one duration at ${t}`).toBe(1);
    expect(new Set(group.map((g) => g.midi)).size, `${label}: unique pitches at ${t}`).toBe(group.length);
    if (i + 1 < ticks.length) expect(t + group[0].dur, `${label}: no overlap at ${t}`).toBeLessThanOrEqual(ticks[i + 1]);
  });
}

describe('arrange: every instrument × level writes exact bars', () => {
  const all = { ...FIXTURES, ...edgeScores() };
  for (const [name, score] of Object.entries(all)) {
    for (const instrument of INSTRUMENTS) {
      for (const level of LEVELS) {
        it(`${name} · ${instrument} · ${level}`, () => {
          for (const extra of [{}, { transpose: 5 }, { transpose: -3, capo: 2 as const, simpleChords: true }]) {
            const arr = arrange(score, settings(instrument, level, extra));
            const end = gridEnd(score.bars);
            expect(arr.tracks.length).toBeGreaterThan(0);
            for (const v of voices(arr)) {
              expectHomophonic(v.notes, v.label);
              for (const n of v.notes) {
                expect(n.dur).toBeGreaterThan(0);
                expect(n.tick).toBeGreaterThanOrEqual(0);
                expect(n.tick + n.dur).toBeLessThanOrEqual(end);
                expect(Number.isFinite(n.start_s) && Number.isFinite(n.end_s)).toBe(true);
              }
              const written = writeBars(v.notes, score.bars, score.time_signature);
              expect(barSums(written)).toEqual(score.bars.map((b) => b.ticks));
            }
            for (const t of arr.tracks) {
              if (!t.tuning) continue;
              for (const n of t.notes) {
                expect(n.string, `${t.name} string`).toBeGreaterThanOrEqual(1);
                expect(t.tuning[n.string! - 1] + (t.capo ?? 0) + n.fret!).toBe(n.midi);
              }
            }
            expect(Number.isInteger(arr.settings.capo)).toBe(true);
            // Determinism.
            expect(arrange(score, settings(instrument, level, extra))).toEqual(arr);
          }
        });
      }
    }
  }
});

describe('arrange: levels stay within their limits on clean input', () => {
  for (const name of ['pop', 'busy', 'waltz', 'flat', 'minor', 'sharpKey', 'builtPop', 'builtWaltz']) {
    for (const instrument of INSTRUMENTS) {
      for (const level of LEVELS) {
        it(`${name} · ${instrument} · ${level}`, () => {
          const arr = arrange(FIXTURES[name], settings(instrument, level));
          const limitWarnings = arr.warnings.filter((w) => /more than|wider than|off the level|above fret|stretch|cannot be played|left out/.test(w));
          expect(limitWarnings).toEqual([]);
        });
      }
    }
  }

  it('judges strums and densities by the meter (compound, x/8 and cut time)', () => {
    const meters: [string, number, number][] = [
      ['6/8', 6, 8],
      ['9/8', 9, 8],
      ['12/8', 12, 8],
      ['3/8', 3, 8],
      ['7/8', 7, 8],
      ['2/2', 2, 2],
    ];
    for (const [label, numerator, denominator] of meters) {
      const score = makeScore({ title: label, numerator, denominator, progression: ['C', 'F', 'G'], seed: 6, parts: true });
      for (const instrument of INSTRUMENTS) {
        for (const level of LEVELS) {
          const arr = arrange(score, settings(instrument, level));
          const limitWarnings = arr.warnings.filter((w) => /more than|wider than|off the level|above fret|stretch|cannot be played|left out/.test(w));
          expect(limitWarnings, `${label} ${instrument} ${level}`).toEqual([]);
        }
      }
    }
  });

  it('still reports real violations', () => {
    const six = makeScore({ numerator: 6, denominator: 8, progression: ['C'], seed: 6 });
    const meter = meterOf(six.time_signature);
    const easy = arrange(six, settings('guitar', 'easy'));
    const strums = easy.tracks[0];
    // A strum moved off the dotted-quarter pulse (to the third eighth) is off the easy grid.
    const shifted = { ...strums, notes: strums.notes.map((n) => (n.tick === 720 ? { ...n, tick: 480 } : n)) };
    expect(validateTrack(shifted, 'easy', six.bars, meter).join(' ')).toMatch(/off the level's rhythm grid/);
    // Four eighths inside one quarter-note span of a 2/2 bar is too busy for an easy line.
    const cut = makeScore({ numerator: 2, denominator: 2, progression: ['C'], seed: 6, noMelody: true });
    const busy = { id: 'v', name: 'Voice', instrument: 'voice' as const, clef: 'treble' as const, staff: 'standard' as const, role: 'melody' as const,
      notes: [0, 120, 240, 360].map((tick) => ({ tick, dur: 120, midi: 60, start_s: 0, end_s: 0, velocity: 90 })) };
    const warnings = validateTrack(busy, 'easy', cut.bars, meterOf(cut.time_signature)).join(' ');
    expect(warnings).toMatch(/more than 2 notes/);
    expect(warnings).toMatch(/off the level's rhythm grid/);
  });

  it('easy lines sit on an eighth-note grid, medium on sixteenths', () => {
    const score = FIXTURES.busy;
    const meter = meterOf(score.time_signature);
    for (const [level, unit] of [['easy', 240], ['medium', 120]] as const) {
      const arr = arrange(score, settings('voice', level));
      for (const n of arr.tracks[0].notes) {
        const bar = score.bars[barIndexAt(score.bars, n.tick)];
        const off = n.tick - bar.tick + virtualStart(bar, meter);
        expect(off % unit, `${level} ${n.tick}`).toBe(0);
        expect(n.dur % unit === 0 || n.tick + n.dur === gridEnd(score.bars), `${level} dur ${n.dur}`).toBe(true);
      }
    }
  });

  it('keeps triplets only at the full level', () => {
    const score = FIXTURES.busy;
    const hasTriplet = (arr: Arrangement) => arr.tracks[0].notes.some((n) => n.tick % 120 !== 0 || n.dur % 120 !== 0);
    expect(hasTriplet(arrange(score, settings('voice', 'full')))).toBe(true);
    expect(hasTriplet(arrange(score, settings('voice', 'medium')))).toBe(false);
  });
});

describe('arrange: transposition', () => {
  const score = FIXTURES.pop; // C major: C G Am F

  it('moves notes, chords and key together', () => {
    const base = arrange(score, settings('voice', 'full'));
    const up = arrange(score, settings('voice', 'full', { transpose: 2 }));
    expect(up.key).toMatchObject({ tonic: 'D', mode: 'major', fifths: 2 });
    expect(up.semitones).toBe(2);
    expect(up.tracks[0].notes.map((n) => n.midi)).toEqual(base.tracks[0].notes.map((n) => n.midi + 2));
    expect(up.chords.slice(0, 4).map((c) => c.symbol)).toEqual(['D', 'A', 'Bm', 'G']);
    expect(up.tracks[0].notes.map((n) => n.lyric)).toEqual(base.tracks[0].notes.map((n) => n.lyric));
  });

  it('spells chords for the new key', () => {
    const flat = arrange(score, settings('voice', 'full', { transpose: 1 }));
    expect(flat.key.tonic).toBe('Db');
    expect(flat.chords.slice(0, 4).map((c) => c.symbol)).toEqual(['Db', 'Ab', 'Bbm', 'Gb']);
    const sharp = arrange(score, settings('voice', 'full', { transpose: -1 }));
    expect(sharp.key.tonic).toBe('B');
    expect(sharp.chords.slice(0, 4).map((c) => c.symbol)).toEqual(['B', 'F#', 'G#m', 'E']);
  });

  it('keeps the score spelling when not transposing', () => {
    const arr = arrange(FIXTURES.extended, settings('piano', 'medium'));
    expect(arr.chords.map((c) => c.symbol)).toContain('Dm7b5');
    expect(arr.chords.map((c) => c.symbol)).toContain('F#dim7');
  });

  it('simplifies chords at easy level and on request', () => {
    const easy = arrange(FIXTURES.extended, settings('voice', 'easy'));
    for (const c of easy.chords) {
      const p = parseChordSymbol(c.symbol);
      if (p) expect(['', 'm', 'dim', 'aug', 'sus2', 'sus4', '5']).toContain(p.suffix);
    }
    const simple = arrange(FIXTURES.flat, settings('guitar', 'medium', { simpleChords: true }));
    expect(simple.chords.map((c) => c.symbol)).not.toContain('Gm7');
  });

  it('puts chord changes on beats at easy level', () => {
    const arr = arrange(FIXTURES.flat, settings('guitar', 'easy'));
    for (const c of arr.chords) expect(c.tick % 480).toBe(0);
  });
});

describe('arrange: guitar', () => {
  it('resolves auto capo to the easiest fret and names the shapes', () => {
    const arr = arrange(FIXTURES.flat, settings('guitar', 'easy'));
    expect(arr.capo?.auto).toBe(true);
    expect(arr.settings.capo).toBe(arr.capo!.fret);
    expect(arr.capo!.fret).toBeGreaterThan(0);
    for (const c of arr.chords) {
      const sounding = chordTones(c.symbol)!.rootPc;
      const shape = chordTones(c.shape)!.rootPc;
      expect(mod12(shape + arr.capo!.fret)).toBe(sounding);
    }
  });

  it('uses open shapes at easy level', () => {
    for (const name of ['pop', 'flat', 'minor', 'sharpKey']) {
      const arr = arrange(FIXTURES[name], settings('guitar', 'easy'));
      for (const c of arr.chords) {
        expect(c.diagram, `${name} ${c.symbol}`).toBeTruthy();
        expect(Math.max(...c.diagram!.frets), `${name} ${c.shape}`).toBeLessThanOrEqual(4);
      }
    }
  });

  it('honours a fixed capo', () => {
    const arr = arrange(FIXTURES.pop, settings('guitar', 'medium', { capo: 2, transpose: 2 }));
    expect(arr.settings.capo).toBe(2);
    expect(arr.capo?.auto).toBe(false);
    expect(arr.chords.slice(0, 4).map((c) => c.shape)).toEqual(['C', 'G', 'Am', 'F']);
    expect(arr.chords.slice(0, 4).map((c) => c.symbol)).toEqual(['D', 'A', 'Bm', 'G']);
  });

  it('strums the chord shape on every beat (easy) and adds a tab melody (medium)', () => {
    const easy = arrange(FIXTURES.pop, settings('guitar', 'easy'));
    expect(easy.tracks.map((t) => t.id)).toEqual(['guitar-chords']);
    expect(easy.tracks[0].display).toBe('slash');
    const strums = new Set(easy.tracks[0].notes.map((n) => n.tick));
    for (const t of strums) expect(t % 480).toBe(0);
    const medium = arrange(FIXTURES.pop, settings('guitar', 'medium'));
    expect(medium.tracks.map((t) => t.id)).toEqual(['guitar-chords', 'guitar-melody']);
    const melody = medium.tracks[1];
    expect(melody.notes.length).toBeGreaterThan(10);
    for (const n of melody.notes) expect(n.fret!).toBeLessThanOrEqual(12);
  });

  it('tabs the transcribed part at full level', () => {
    const arr = arrange(FIXTURES.busy, settings('guitar', 'full'));
    expect(arr.tracks.map((t) => t.id)).toEqual(['guitar']);
    expect(arr.tracks[0].tuning).toEqual(GUITAR_TUNING);
    expect(arr.tracks[0].notes.length).toBeGreaterThan(50);
  });

  it('falls back to the medium chart without a transcription', () => {
    const arr = arrange(FIXTURES.pop, settings('guitar', 'full'));
    expect(arr.tracks.map((t) => t.id)).toEqual(['guitar-chords', 'guitar-melody']);
    expect(arr.warnings.join(' ')).toMatch(/No transcribed guitar part/);
  });

  it('judges the full-level fallback melody (triplets as sung) by the full limits', () => {
    const score = makeScore({ title: 'Triplets', triplets: true, busy: true, seed: 21 });
    const arr = arrange(score, settings('guitar', 'full'));
    const melody = arr.tracks.find((t) => t.id === 'guitar-melody')!;
    // The melody keeps its triplets…
    expect(melody.notes.some((n) => n.tick % 120 !== 0)).toBe(true);
    // …and that is not reported as a problem.
    expect(arr.warnings.filter((w) => /off the level|more than/.test(w))).toEqual([]);
    // At medium the same melody is on sixteenths.
    const medium = arrange(score, settings('guitar', 'medium')).tracks.find((t) => t.id === 'guitar-melody')!;
    expect(medium.notes.every((n) => n.tick % 120 === 0)).toBe(true);
  });
});

describe('arrange: piano', () => {
  it('easy: melody in the right hand, chord roots in the left', () => {
    const arr = arrange(FIXTURES.pop, settings('piano', 'easy'));
    const left = arr.tracks[0].notes.filter((n) => n.hand === 'L');
    const right = arr.tracks[0].notes.filter((n) => n.hand === 'R');
    expect(right.length).toBeGreaterThan(10);
    for (const n of left) {
      expect(n.midi).toBeGreaterThanOrEqual(48);
      expect(n.midi).toBeLessThan(60);
      const chord = arr.chords.find((c) => c.tick <= n.tick && n.tick < c.tick + c.dur)!;
      expect(mod12(n.midi)).toBe(chordTones(chord.symbol)!.rootPc);
    }
    // One note per chord per bar.
    expect(new Set(left.map((n) => n.tick)).size).toBe(left.length);
  });

  it('medium: closest-inversion triads in the left hand', () => {
    const arr = arrange(FIXTURES.pop, settings('piano', 'medium'));
    const left = arr.tracks[0].notes.filter((n) => n.hand === 'L');
    const byTick = new Map<number, number[]>();
    for (const n of left) byTick.set(n.tick, [...(byTick.get(n.tick) ?? []), n.midi]);
    let prev: number[] | null = null;
    for (const [tick, midis] of [...byTick.entries()].sort((a, b) => a[0] - b[0])) {
      expect(midis.length).toBe(3);
      expect(Math.max(...midis) - Math.min(...midis)).toBeLessThanOrEqual(9);
      const chord = arr.chords.find((c) => c.tick <= tick && tick < c.tick + c.dur)!;
      for (const m of midis) expect(chord.pcs).toContain(mod12(m));
      if (prev) {
        // Voice leading: the hand moves less than a fifth on average.
        const move = midis.reduce((a, m, i) => a + Math.abs(m - prev![i]), 0) / 3;
        expect(move).toBeLessThanOrEqual(5);
      }
      prev = [...midis].sort((a, b) => a - b);
    }
  });

  it('full: splits a transcribed part between the hands', () => {
    const arr = arrange(FIXTURES.busy, settings('piano', 'full'));
    const left = arr.tracks[0].notes.filter((n) => n.hand === 'L');
    const right = arr.tracks[0].notes.filter((n) => n.hand === 'R');
    expect(left.length).toBeGreaterThan(10);
    expect(right.length).toBeGreaterThan(10);
    const meanL = left.reduce((a, n) => a + n.midi, 0) / left.length;
    const meanR = right.reduce((a, n) => a + n.midi, 0) / right.length;
    expect(meanR).toBeGreaterThan(meanL + 7);
  });
});

describe('arrange: bass', () => {
  it('easy: roots (or slash basses) on chord changes, low frets', () => {
    const arr = arrange(FIXTURES.compound, settings('bass', 'easy'));
    const track = arr.tracks[0];
    expect(track.tuning).toEqual(BASS_TUNING);
    for (const n of track.notes) {
      const chord = arr.chords.find((c) => c.tick <= n.tick && n.tick < c.tick + c.dur)!;
      const t = chordTones(chord.symbol)!;
      expect(mod12(n.midi)).toBe(t.bassPc ?? t.rootPc);
      expect(n.fret!).toBeLessThanOrEqual(5);
    }
  });

  it('medium: only roots (or slash basses) and chord fifths', () => {
    for (const name of ['pop', 'flat', 'compound', 'extended']) {
      const arr = arrange(FIXTURES[name], settings('bass', 'medium'));
      for (const n of arr.tracks[0].notes) {
        const chord = arr.chords.find((c) => c.tick <= n.tick && n.tick < c.tick + c.dur)!;
        const t = chordTones(chord.symbol)!;
        expect([t.bassPc ?? t.rootPc, chordFifthPc(chord.symbol)], `${name} ${chord.symbol}`).toContain(mod12(n.midi));
      }
    }
  });

  it('medium: the fifth of a diminished or augmented chord is its own fifth', () => {
    for (const parts of [false, true]) {
      // With a transcription the bass follows its rhythm; without one it alternates root and fifth.
      const score = makeScore({ bars: 8, progression: ['C', 'Bdim', 'F#m7b5', 'Caug', 'G/B', 'Am/G', 'E7/G#', 'Am'], seed: 3, parts });
      const arr = arrange(score, settings('bass', 'medium'));
      for (const c of arr.chords) {
        const t = chordTones(c.symbol)!;
        const notes = arr.tracks[0].notes.filter((n) => n.tick >= c.tick && n.tick < c.tick + c.dur);
        expect(notes.length, c.symbol).toBeGreaterThan(0);
        for (const n of notes) expect([...t.pcs, t.bassPc], `${c.symbol} ${n.midi}`).toContain(mod12(n.midi));
      }
    }
  });
});

describe('arrange: piano full without a transcription', () => {
  it('builds the left hand on the slash bass from chord tones only', () => {
    const score = makeScore({ bars: 8, progression: ['C', 'Bdim', 'F#m7b5', 'Caug', 'G/B', 'Am/G', 'E7/G#', 'D/F#'], seed: 3 });
    const arr = arrange(score, settings('piano', 'full'));
    expect(arr.tracks[0].role).toBe('melody');
    for (const c of arr.chords) {
      const t = chordTones(c.symbol)!;
      const left = arr.tracks[0].notes.filter((n) => n.hand === 'L' && n.tick === c.tick);
      expect(left.length, c.symbol).toBeGreaterThanOrEqual(2);
      const lowest = Math.min(...left.map((n) => n.midi));
      expect(mod12(lowest), `${c.symbol} bass`).toBe(t.bassPc ?? t.rootPc);
      for (const n of left) expect([...t.pcs, t.bassPc], `${c.symbol} ${n.midi}`).toContain(mod12(n.midi));
      expect(Math.max(...left.map((n) => n.midi)) - lowest, `${c.symbol} span`).toBeLessThanOrEqual(12);
    }
    // G/B: B2 D3 G3 (a first-inversion G chord), not B F# B.
    const gb = arr.chords.find((c) => c.symbol === 'G/B')!;
    expect(arr.tracks[0].notes.filter((n) => n.hand === 'L' && n.tick === gb.tick).map((n) => n.midi)).toEqual([47, 50, 55]);
  });
});

describe('arrange: voice and vocal range', () => {
  it('moves the melody by octaves into the chosen range', () => {
    const high = makeScore({ centre: 76, seed: 3 });
    const bass = VOCAL_RANGES.find((r) => r.label === 'Bass')!;
    const arr = arrange(high, settings('voice', 'medium', { vocalRange: bass }));
    expect(Math.abs(arr.octaveShift!) % 12).toBe(0);
    expect(arr.octaveShift!).toBeLessThan(0);
    expect(arr.semitones).toBe(arr.octaveShift);
    const notes = arr.tracks[0].notes;
    const inside = notes.filter((n) => n.midi >= bass.low && n.midi <= bass.high).length;
    expect(inside / notes.length).toBeGreaterThan(0.9);
    expect(arr.tracks[0].clef).not.toBe('treble');
    expect(arr.key.tonic).toBe('C'); // an octave move is not a key change
  });

  it('fitToRange finds the smallest key change that fits', () => {
    const score = makeScore({ centre: 70, seed: 3 });
    const tenor = VOCAL_RANGES.find((r) => r.label === 'Tenor')!;
    const fit = fitToRange(score.melody.map((n) => ({ midi: n.midi, dur: n.dur })), tenor)!;
    expect(Math.abs(fit.transpose)).toBeLessThanOrEqual(6);
    expect(fit.low).toBeGreaterThanOrEqual(tenor.low);
    expect(fit.high).toBeLessThanOrEqual(tenor.high);
    expect(fit.outside).toBe(0);
  });

  it('fitToRange keeps the song key when the melody already fits', () => {
    // C4–F4 sits inside the tenor range (C3–A4) as written; a centred fit would be 4 semitones down.
    const tenor = VOCAL_RANGES.find((r) => r.label === 'Tenor')!;
    const melody = [60, 62, 64, 65, 64, 62, 60].map((midi) => ({ midi, dur: 480 }));
    expect(fitToRange(melody, tenor)).toMatchObject({ transpose: 0, outside: 0 });
    // When the song key does not fit, the smallest change that fits wins (+1, not the equally fitting +2).
    expect(fitToRange(melody, { low: 61, high: 67 })).toMatchObject({ transpose: 1, outside: 0 });
  });

  it('warns when notes stay outside the range', () => {
    const wide = makeScore({ centre: 66, seed: 3 });
    const narrow = { label: 'Narrow', low: 64, high: 68 };
    const arr = arrange(wide, settings('voice', 'easy', { vocalRange: narrow }));
    expect(arr.warnings.join(' ')).toMatch(/outside the Narrow range/);
  });

  it('reports missing material instead of failing', () => {
    const arr = arrange(FIXTURES.noMelody, settings('voice', 'medium'));
    expect(arr.tracks[0].notes).toEqual([]);
    expect(arr.warnings.join(' ')).toMatch(/No vocal melody/);
    const empty = arrange(edgeScores().empty, settings('guitar', 'easy'));
    expect(empty.warnings.join(' ')).toMatch(/no bar grid/);
  });
});
