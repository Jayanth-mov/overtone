// @vitest-environment node
/**
 * The generated alphaTex is checked with alphaTab's own importer: no
 * diagnostics, one master bar per score bar, every bar of every staff adds up
 * to its length, pitches/frets, ties, lyrics and chord symbols survive.
 */
import * as alphaTab from '@coderline/alphatab';
import { describe, expect, it } from 'vitest';
import type { Score } from '../types';
import { arrange } from './arrange';
import { toAlphaTex, texString } from './alphatex';
import { FIXTURES, INSTRUMENTS, LEVELS, edgeScores, settings, voices } from './testkit';
import type { Arrangement } from './types';

type ATScore = alphaTab.model.Score;

function load(tex: string): { score: ATScore | null; errors: string[] } {
  const imp = new alphaTab.importer.AlphaTexImporter();
  imp.logErrors = false;
  imp.initFromString(tex, new alphaTab.Settings());
  let score: ATScore | null = null;
  const errors: string[] = [];
  try {
    score = imp.readScore();
  } catch (e) {
    errors.push(String(e));
  }
  for (const bag of [imp.lexerDiagnostics, imp.parserDiagnostics, imp.semanticDiagnostics]) {
    for (const d of bag.items) {
      // Severity 0 = hint (e.g. "the dots can be removed"); anything else is a problem.
      if (d.severity > 0) errors.push(`AT${d.code}: ${d.message}`);
    }
  }
  return { score, errors };
}

/** Ticks of a written beat in alphaTab's resolution (960 per quarter). */
function beatTicks(beat: alphaTab.model.Beat): number {
  let t = 3840 / beat.duration;
  if (beat.dots === 1) t *= 1.5;
  else if (beat.dots === 2) t *= 1.75;
  if (beat.hasTuplet) t = (t * beat.tupletDenominator) / beat.tupletNumerator;
  return t;
}

function checkScore(arr: Arrangement, at: ATScore, label: string) {
  const bars = arr.bars.length ? arr.bars : [{ ticks: (1920 / arr.timeSignature.denominator) * arr.timeSignature.numerator, pickup: false }];
  expect(at.masterBars.length, `${label}: master bars`).toBe(bars.length);
  bars.forEach((b, i) => expect(at.masterBars[i].isAnacrusis, `${label}: anacrusis ${i}`).toBe(b.pickup && i === 0));
  for (const track of at.tracks) {
    for (const staff of track.staves) {
      staff.bars.forEach((bar, i) => {
        const sum = bar.voices[0].beats.reduce((acc, bt) => acc + beatTicks(bt), 0);
        expect(sum, `${label}: ${track.name} staff ${staff.index} bar ${i}`).toBeCloseTo(bars[i].ticks * 2, 6);
      });
    }
  }
}

describe('toAlphaTex: alphaTab accepts every arrangement', () => {
  const all: Record<string, Score> = { ...FIXTURES, ...edgeScores() };
  for (const [name, score] of Object.entries(all)) {
    for (const instrument of INSTRUMENTS) {
      for (const level of LEVELS) {
        it(`${name} · ${instrument} · ${level}`, () => {
          const variants = [
            settings(instrument, level),
            settings(instrument, level, { transpose: 3, notation: 'tab' }),
            settings(instrument, level, { transpose: -5, notation: 'standard', capo: 1 }),
          ];
          for (const s of variants) {
            const arr = arrange(score, s);
            const tex = toAlphaTex(arr);
            const { score: at, errors } = load(tex);
            expect(errors, `${name} ${instrument} ${level} ${JSON.stringify(s)}\n${tex.slice(0, 2000)}`).toEqual([]);
            checkScore(arr, at!, `${name} ${instrument} ${level}`);
          }
        });
      }
    }
  }
});

describe('toAlphaTex: content survives the round trip', () => {
  it('writes every attack with the right pitch, in order', () => {
    for (const instrument of INSTRUMENTS) {
      for (const level of LEVELS) {
        const arr = arrange(FIXTURES.busy, settings(instrument, level, { transpose: 2 }));
        const { score: at } = load(toAlphaTex(arr));
        const atStaves = at!.tracks.flatMap((t) => t.staves);
        const ours = voices(arr);
        expect(atStaves.length).toBe(ours.length);
        ours.forEach((v, i) => {
          const want = [...v.notes].sort((a, b) => a.tick - b.tick || a.midi - b.midi).map((n) => n.midi);
          const got: number[] = [];
          for (const bar of atStaves[i].bars) {
            for (const beat of bar.voices[0].beats) {
              const attacks = beat.notes.filter((n) => !n.isTieDestination).map((n) => n.realValue);
              got.push(...attacks.sort((a, b) => a - b));
            }
          }
          expect(got, `${instrument} ${level} ${v.label}`).toEqual(want);
        });
      }
    }
  });

  it('ties every continuation to its origin', () => {
    const arr = arrange(FIXTURES.busy, settings('voice', 'full'));
    const { score: at } = load(toAlphaTex(arr));
    let ties = 0;
    for (const bar of at!.tracks[0].staves[0].bars) {
      for (const beat of bar.voices[0].beats) {
        for (const n of beat.notes) {
          if (n.isTieDestination) {
            ties++;
            expect(n.tieOrigin).not.toBeNull();
            expect(n.tieOrigin!.realValue).toBe(n.realValue);
          }
        }
      }
    }
    expect(ties).toBeGreaterThan(0);
  });

  it('puts lyrics under the melody and chord symbols above it', () => {
    const arr = arrange(FIXTURES.pop, settings('voice', 'medium'));
    const { score: at } = load(toAlphaTex(arr));
    const beats = at!.tracks[0].staves[0].bars.flatMap((b) => b.voices[0].beats);
    const lyrics = beats.filter((b) => b.lyrics && b.lyrics.length).map((b) => b.lyrics![0]);
    const sung = arr.tracks[0].notes.filter((n) => n.lyric && n.lyric !== '_').map((n) => n.lyric);
    expect(lyrics).toEqual(sung);
    const chordNames = beats.filter((b) => b.chordId).map((b) => b.chord!.name);
    expect(chordNames).toEqual(arr.chords.map((c) => c.symbol));
  });

  it('can hide lyrics and chords', () => {
    const arr = arrange(FIXTURES.pop, settings('voice', 'medium'));
    const { score: at } = load(toAlphaTex(arr, { showLyrics: false, showChords: false }));
    const beats = at!.tracks[0].staves[0].bars.flatMap((b) => b.voices[0].beats);
    expect(beats.some((b) => b.lyrics && b.lyrics.length)).toBe(false);
    expect(beats.some((b) => b.chordId)).toBe(false);
  });

  it('sets key signature, tuning, capo and guitar chord diagrams', () => {
    const arr = arrange(FIXTURES.flat, settings('guitar', 'easy'));
    const { score: at } = load(toAlphaTex(arr));
    const staff = at!.tracks[0].staves[0];
    expect(staff.capo).toBe(arr.capo!.fret);
    expect(staff.stringTuning.tunings).toEqual([64, 59, 55, 50, 45, 40]);
    expect(staff.showSlash).toBe(true);
    expect(staff.showTablature).toBe(true);
    expect(at!.masterBars[0].keySignature).toBe(arr.key.fifths);
    const shapes = [...staff.chords!.values()].filter((c) => c.showDiagram).map((c) => c.name);
    expect(new Set(shapes)).toEqual(new Set(arr.chords.map((c) => c.shape)));
  });

  it('writes piano as a grand staff', () => {
    const arr = arrange(FIXTURES.pop, settings('piano', 'medium'));
    const { score: at } = load(toAlphaTex(arr));
    expect(at!.tracks[0].staves.length).toBe(2);
    expect(at!.tracks[0].staves[1].bars[0].clef).toBe(alphaTab.model.Clef.F4);
  });

  it('marks sections', () => {
    const arr = arrange(FIXTURES.pop, settings('voice', 'easy'));
    const { score: at } = load(toAlphaTex(arr));
    const marks = at!.masterBars.filter((m) => m.section).map((m) => [m.index, m.section!.text]);
    expect(marks).toEqual(arr.sections!.map((s) => [s.start_bar, s.label]));
  });

  it('makes strings safe', () => {
    expect(texString('say "hi" \\ now\n')).toBe('"say ”hi” / now "');
    const score = { ...FIXTURES.pop, title: 'He said "go" \\ back' };
    const { errors } = load(toAlphaTex(arrange(score, settings('voice', 'easy'))));
    expect(errors).toEqual([]);
  });
});
