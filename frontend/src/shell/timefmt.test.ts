import { describe, expect, it } from 'vitest';
import { makeScore } from './testing/fixtures';
import { formatLength, formatPosition, musicalClock, parseLength, parsePosition, parseTime } from './timefmt';

// 120 BPM, 4/4, first beat at 0 s: a beat is 0.5 s, a bar is 2 s.
const score = makeScore({ songId: 's', bpm: 120, offset_s: 0 });
const clock = musicalClock(score)!;
const pickupScore = makeScore({ songId: 'p', bpm: 120, offset_s: 0, pickup: true });
const pickupClock = musicalClock(pickupScore)!;

describe('parseTime', () => {
  it('accepts m:ss.mmm, plain seconds and h:m:s', () => {
    expect(parseTime('1:23.456')).toBeCloseTo(83.456);
    expect(parseTime('83.5')).toBeCloseTo(83.5);
    expect(parseTime('0:05')).toBe(5);
    expect(parseTime('1:02:03.5')).toBeCloseTo(3723.5);
    expect(parseTime(' -0:01 ')).toBe(-1);
    expect(parseTime('.5')).toBe(0.5);
  });

  it('rejects malformed input', () => {
    for (const bad of ['', 'abc', '1:75', '1::2', '1:2:3:4', '1.2.3', ':30']) expect(parseTime(bad)).toBeNull();
  });
});

describe('time format', () => {
  it('formats positions and lengths as m:ss.mmm', () => {
    expect(formatPosition(83.4567, 'time', clock)).toBe('1:23.457');
    expect(formatLength(10, 17.5, 'time', clock)).toBe('0:07.500');
    expect(formatPosition(Number.NaN, 'time', null)).toBe('—');
  });

  it('falls back to time when there is no beat grid', () => {
    expect(formatPosition(5, 'bars', null)).toBe('0:05.000');
    expect(parsePosition('0:05', 'bars', null)).toBe(5);
  });
});

describe('bars and beats', () => {
  it('formats bar.beat.tick', () => {
    expect(formatPosition(0, 'bars', clock)).toBe('1.1.000');
    expect(formatPosition(2.75, 'bars', clock)).toBe('2.2.240'); // bar 2, beat 2, half a beat
    expect(formatPosition(score.bars.at(-1)!.end_s + 2, 'bars', clock)).toBe(`${score.bars.length + 2}.1.000`);
  });

  it('numbers a pickup bar 0', () => {
    expect(formatPosition(0, 'bars', pickupClock)).toBe('0.1.000');
    expect(formatPosition(0.5, 'bars', pickupClock)).toBe('1.1.000');
  });

  it('round-trips positions', () => {
    for (const t of [0, 0.5, 2.75, 17.25, 60]) {
      expect(parsePosition(formatPosition(t, 'bars', clock), 'bars', clock)).toBeCloseTo(t, 6);
    }
    expect(parsePosition('3', 'bars', clock)).toBeCloseTo(4); // bar 3 starts at 4 s
    expect(parsePosition('3.2', 'bars', clock)).toBeCloseTo(4.5);
    expect(parsePosition('0:04.5', 'bars', clock)).toBeCloseTo(4.5); // decimal time is always accepted
  });

  it('rejects positions that do not exist', () => {
    expect(parsePosition('3.5', 'bars', clock)).toBeNull(); // only 4 beats in a bar
    expect(parsePosition('3.1.480', 'bars', clock)).toBeNull(); // ticks are 0..479
    expect(parsePosition('0', 'bars', clock)).toBeNull(); // no pickup bar here
    expect(parsePosition('x.y', 'bars', clock)).toBeNull();
  });

  it('formats and parses lengths as bars.beats.ticks counts', () => {
    expect(formatLength(4, 9.25, 'bars', clock)).toBe('2.2.240');
    expect(parseLength('2.2.240', 'bars', clock, 4)).toBeCloseTo(5.25);
    expect(parseLength('1', 'bars', clock, 4)).toBeCloseTo(2);
    expect(parseLength('0:03', 'bars', clock, 4)).toBe(3);
    expect(parseLength('-1', 'time', clock, 0)).toBeNull();
  });
});
