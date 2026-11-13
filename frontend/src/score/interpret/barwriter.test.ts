import { describe, expect, it } from 'vitest';
import type { Bar, TimeSignature } from '../types';
import { barSums, splitBinary, writeBars, type WrittenBar } from './barwriter';
import { levelAt, meterOf } from './meter';

interface N {
  tick: number;
  dur: number;
  midi: number;
}

function grid(ts: TimeSignature, count: number, pickup = 0): Bar[] {
  const barTicks = (1920 / ts.denominator) * ts.numerator;
  const bars: Bar[] = [];
  let tick = 0;
  if (pickup) {
    bars.push({ index: 0, tick: 0, ticks: pickup, start_s: 0, end_s: 0.5, beats_s: [0], pickup: true });
    tick = pickup;
  }
  for (let i = 0; i < count; i++) {
    bars.push({ index: bars.length, tick, ticks: barTicks, start_s: tick / 960, end_s: (tick + barTicks) / 960, beats_s: [tick / 960], pickup: false });
    tick += barTicks;
  }
  return bars;
}

/** Compact description of a written bar: "4" quarter, "8." dotted eighth, "8t" triplet, "r" rest, "~" tied. */
function describe_(bar: WrittenBar<N>): string {
  return bar.beats
    .map((b) => `${b.rest ? 'r' : ''}${b.value}${b.dots ? '.' : ''}${b.tuplet ? 't' : ''}${b.notes.some((n) => n.tie) ? '~' : ''}`)
    .join(' ');
}

const n = (tick: number, dur: number, midi = 60): N => ({ tick, dur, midi });
const four = { numerator: 4, denominator: 4 };

describe('bar writer: notation rules', () => {
  it('fills an empty bar with rests', () => {
    const out = writeBars([], grid(four, 1), four);
    expect(describe_(out[0])).toBe('r1');
  });

  it('writes whole, dotted and plain values that start on strong beats', () => {
    expect(describe_(writeBars([n(0, 1920)], grid(four, 1), four)[0])).toBe('1');
    expect(describe_(writeBars([n(0, 1440)], grid(four, 1), four)[0])).toBe('2. r4');
    expect(describe_(writeBars([n(960, 720), n(1680, 240)], grid(four, 1), four)[0])).toBe('r2 4. 8');
  });

  it('shows the middle of a 4/4 bar', () => {
    // A half note on beat 2 becomes two tied quarters.
    expect(describe_(writeBars([n(480, 960)], grid(four, 1), four)[0])).toBe('r4 4 4~ r4');
    // A dotted quarter on beat 2 is split at beat 3.
    expect(describe_(writeBars([n(480, 720)], grid(four, 1), four)[0])).toBe('r4 4 8~ r8 r4');
  });

  it('splits off-beat notes at the next beat', () => {
    expect(describe_(writeBars([n(240, 480)], grid(four, 1), four)[0])).toBe('r8 8 8~ r8 r2');
  });

  it('allows syncopation inside one beat', () => {
    expect(describe_(writeBars([n(0, 120), n(120, 240), n(360, 120)], grid(four, 1), four)[0])).toBe('16 8 16 r4 r2');
  });

  it('allows a half note on beat 2 of 3/4', () => {
    const ts = { numerator: 3, denominator: 4 };
    expect(describe_(writeBars([n(0, 480), n(480, 960)], grid(ts, 1), ts)[0])).toBe('4 2');
  });

  it('uses dotted values in compound time', () => {
    const ts = { numerator: 6, denominator: 8 };
    expect(describe_(writeBars([n(0, 720), n(720, 240), n(960, 240), n(1200, 240)], grid(ts, 1), ts)[0])).toBe('4. 8 8 8');
    expect(describe_(writeBars([n(0, 1440)], grid(ts, 1), ts)[0])).toBe('2.');
    expect(describe_(writeBars([n(240, 480)], grid(ts, 1), ts)[0])).toBe('r8 4 r4.');
  });

  it('ties notes over bar lines and restarts the beat structure', () => {
    const out = writeBars([n(1440, 960)], grid(four, 2), four);
    expect(describe_(out[0])).toBe('r2 r4 4');
    expect(describe_(out[1])).toBe('4~ r4 r2');
  });

  it('writes rests beat by beat in simple time', () => {
    expect(describe_(writeBars([n(720, 240), n(960, 960)], grid(four, 1), four)[0])).toBe('r4 r8 8 2');
    const ts = { numerator: 3, denominator: 4 };
    expect(describe_(writeBars([n(0, 480)], grid(ts, 1), ts)[0])).toBe('4 r4 r4');
    expect(describe_(writeBars([], grid(ts, 1), ts)[0])).toBe('r2.');
  });

  it('writes triplets inside one beat', () => {
    const out = writeBars([n(0, 160, 60), n(160, 160, 62), n(320, 160, 64), n(480, 1440)], grid(four, 1), four);
    expect(describe_(out[0])).toBe('8t 8t 8t 4 2~');
    const mixed = writeBars([n(0, 320, 60), n(320, 160, 62)], grid(four, 1), four);
    expect(describe_(mixed[0])).toBe('4t 8t r4 r2');
  });

  it('splits at forced points (chord changes) with ties', () => {
    const out = writeBars([n(0, 1920)], grid(four, 1), four, { splitAt: [960] });
    expect(describe_(out[0])).toBe('2 2~');
    expect(out[0].beats[1].attack).toBe(false);
  });

  it('right-aligns the pickup bar', () => {
    const bars = grid(four, 1, 480);
    const out = writeBars([n(240, 240), n(480, 1920)], bars, four);
    expect(describe_(out[0])).toBe('r8 8');
    expect(out[0].pickup).toBe(true);
    expect(barSums(out)).toEqual([480, 1920]);
  });

  it('gives irregular bars their own time signature', () => {
    const bars = grid(four, 2);
    bars[1] = { ...bars[1], ticks: 1440 };
    const out = writeBars([n(1920, 1440)], bars, four);
    expect(out[1].timeSignature).toEqual({ numerator: 3, denominator: 4 });
    expect(describe_(out[1])).toBe('2.');
  });

  it('marks attacks, ties and chords consistently', () => {
    const out = writeBars([n(0, 480, 60), n(0, 480, 64), n(0, 480, 67)], grid(four, 1), four);
    const first = out[0].beats[0];
    expect(first.notes.map((x) => x.note.midi)).toEqual([60, 64, 67]);
    expect(first.attack).toBe(true);
    expect(first.notes.every((x) => !x.tie)).toBe(true);
  });

  it('clips overlapping input instead of failing', () => {
    const out = writeBars([n(0, 960, 60), n(480, 960, 62)], grid(four, 1), four);
    expect(barSums(out)).toEqual([1920]);
  });

  it('snaps positions that cannot be written', () => {
    // 16th and triplet positions mixed in one beat.
    const out = writeBars([n(0, 120, 60), n(120, 200, 62), n(320, 160, 64)], grid(four, 1), four);
    expect(barSums(out)).toEqual([1920]);
  });
});

describe('bar writer: properties', () => {
  const meters: TimeSignature[] = [
    { numerator: 4, denominator: 4 },
    { numerator: 3, denominator: 4 },
    { numerator: 2, denominator: 4 },
    { numerator: 5, denominator: 4 },
    { numerator: 6, denominator: 8 },
    { numerator: 12, denominator: 8 },
    { numerator: 2, denominator: 2 },
    { numerator: 3, denominator: 8 },
    { numerator: 7, denominator: 8 },
    { numerator: 6, denominator: 4 },
  ];

  function rand(seed: number) {
    let s = seed;
    return () => {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      return s / 0x7fffffff;
    };
  }

  function valueTicks(value: number, dots: number, tuplet: number): number {
    let t = 1920 / value;
    if (dots) t *= 1.5;
    if (tuplet) t = (t * 2) / 3;
    return t;
  }

  for (const ts of meters) {
    for (const pickup of [0, 240, 480]) {
      it(`writes ${ts.numerator}/${ts.denominator}${pickup ? ` with a ${pickup}-tick pickup` : ''} exactly`, () => {
        const r = rand(ts.numerator * 31 + ts.denominator + pickup);
        const meter = meterOf(ts);
        const bars = grid(ts, 12, pickup);
        const end = bars[bars.length - 1].tick + bars[bars.length - 1].ticks;
        const allowTriplets = !meter.compound && meter.pulseTicks === 480;
        for (let trial = 0; trial < 20; trial++) {
          // Random monophonic line on a 16th grid, with optional triplet beats.
          const notes: N[] = [];
          let t = Math.floor(r() * 4) * 120;
          while (t < end) {
            const pulse0 = Math.floor(t / 480) * 480;
            if (allowTriplets && pickup === 0 && t === pulse0 && r() < 0.15) {
              for (let k = 0; k < 3 && t + 160 <= end; k++) {
                if (r() < 0.85) notes.push(n(t, 160, 60 + k));
                t += 160;
              }
              continue;
            }
            const len = [120, 240, 360, 480, 720, 960, 1440, 2400][Math.floor(r() * 8)];
            const dur = Math.min(len, end - t);
            if (r() < 0.8) notes.push(n(t, dur, 60 + Math.floor(r() * 12)));
            t += dur + (r() < 0.2 ? 120 : 0);
          }
          const out = writeBars(notes, bars, ts);
          expect(barSums(out)).toEqual(bars.map((b) => b.ticks));
          for (const bar of out) {
            for (const b of bar.beats) {
              expect(valueTicks(b.value, b.dots, b.tuplet)).toBeCloseTo(b.ticks, 6);
            }
            // Off-beat pieces never cross a pulse (only checked for regular bars).
            if (!bar.pickup) {
              for (const b of bar.beats) {
                const s = b.tick - bar.tick;
                if (levelAt(s, meter) >= 3) {
                  expect(Math.floor(s / meter.pulseTicks)).toBe(Math.floor((s + b.ticks - 1) / meter.pulseTicks));
                }
              }
            }
          }
          // Every note is fully written: its pieces add up to its duration, and only the first is an attack.
          const written = new Map<N, { total: number; attacks: number; ties: number }>();
          for (const bar of out) {
            for (const b of bar.beats) {
              for (const wn of b.notes) {
                const w = written.get(wn.note) ?? { total: 0, attacks: 0, ties: 0 };
                w.total += b.ticks;
                if (b.attack) w.attacks++;
                if (wn.tie) w.ties++;
                written.set(wn.note, w);
              }
            }
          }
          for (const note of notes) {
            const w = written.get(note);
            expect(w, `note at ${note.tick}`).toBeDefined();
            expect(w!.total).toBe(note.dur);
            expect(w!.attacks).toBe(1);
          }
        }
      });
    }
  }

  it('prefers breaks at the strongest positions', () => {
    const m = meterOf({ numerator: 5, denominator: 4 });
    expect(splitBinary(0, 2400, m).map((p) => p.e - p.s)).toEqual([1440, 960]);
    const m4 = meterOf(four);
    expect(splitBinary(0, 1680, m4).map((p) => p.e - p.s)).toEqual([960, 720]);
    expect(splitBinary(360, 1920, m4).map((p) => p.e - p.s)).toEqual([120, 480, 960]);
  });
});
