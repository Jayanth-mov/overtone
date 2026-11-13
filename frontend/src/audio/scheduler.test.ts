import { describe, expect, it } from 'vitest';
import { Timeline, type ClockSegment } from './clock';
import {
  cleanTimes,
  clicksInPiece,
  guideInPiece,
  isDownbeat,
  localMeter,
  lowerBound,
  makeGuideTrack,
  planCountIn,
  type ClickEvent,
} from './scheduler';

const seg = (p: Partial<ClockSegment>): ClockSegment => ({ ctx: 0, song: 0, rate: 1, loop: null, end: 100, ...p });

/** 100 bpm, 4/4: beats every 0.6 s, downbeats every 2.4 s. */
const BEAT = 0.6;
const beats = Array.from({ length: 160 }, (_, i) => +(i * BEAT).toFixed(9));
const downbeats = beats.filter((_, i) => i % 4 === 0);

/** Run the scheduler over [from, to) in windows of `step`, like the engine's lookahead tick. */
function scheduleClicks(tl: Timeline, from: number, to: number, step: number): ClickEvent[] {
  const out: ClickEvent[] = [];
  for (let a = from; a < to; a += step) {
    const b = Math.min(to, a + step);
    for (const p of tl.pieces(a, b)) out.push(...clicksInPiece(p, a, b, beats, downbeats));
  }
  return out;
}

describe('helpers', () => {
  it('lowerBound / cleanTimes / isDownbeat', () => {
    expect(lowerBound([1, 2, 2, 3], 2)).toBe(1);
    expect(lowerBound([1, 2, 3], 4)).toBe(3);
    expect(cleanTimes([3, NaN, 1, 1, -2, 2])).toEqual([1, 2, 3]);
    expect(isDownbeat(downbeats, 2.4)).toBe(true);
    expect(isDownbeat(downbeats, 2.4 + 5e-4)).toBe(true); // tolerance for float noise
    expect(isDownbeat(downbeats, 3.0)).toBe(false);
  });
});

describe('metronome clicks', () => {
  it('fall on the beats at 1×, with accented downbeats', () => {
    const tl = new Timeline(seg({ ctx: 10, song: 1.0, rate: 1 }));
    const clicks = scheduleClicks(tl, 10, 13, 0.3);
    expect(clicks.map((c) => +(c.time - 10 + 1).toFixed(9))).toEqual([1.2, 1.8, 2.4, 3.0, 3.6]);
    expect(clicks.map((c) => c.accent)).toEqual([false, false, true, false, false]);
  });

  it('follow the speed', () => {
    const tl = new Timeline(seg({ ctx: 0, song: 0, rate: 0.75 }));
    const clicks = scheduleClicks(tl, 0, 2, 0.1);
    expect(clicks.map((c) => +c.time.toFixed(9))).toEqual([0, 0.8, 1.6]);
  });

  it('never duplicate or drop a beat whatever the window boundaries', () => {
    const tl = new Timeline(seg({ ctx: 0.0137, song: 3.3, rate: 1.17 }));
    const ref = scheduleClicks(tl, 0, 20, 20).map((c) => c.time);
    for (const step of [0.025, 0.1, 0.29, 0.6, 1.3]) {
      expect(scheduleClicks(tl, 0, 20, step).map((c) => c.time)).toEqual(ref);
    }
  });

  it('follow loops: each pass clicks the loop beats once, a beat on the loop end is not doubled', () => {
    // Loop [6.0, 7.8): 7.8 is itself a beat, and so is 6.0. Previously the wrap
    // clicked both at the same instant.
    const tl = new Timeline(seg({ ctx: 0, song: 6.0, rate: 1, loop: { start: 6.0, end: 7.8 } }));
    // Three passes (stop just short of the fourth, which starts at 3 × 1.8 s).
    const clicks = scheduleClicks(tl, 0, 5.3, 0.025);
    const times = clicks.map((c) => +c.time.toFixed(6));
    expect(new Set(times).size).toBe(times.length);
    expect(times).toEqual([0, 0.6, 1.2, 1.8, 2.4, 3.0, 3.6, 4.2, 4.8]);
    // 7.2 is a downbeat (beat 12): accented on every pass.
    expect(clicks.map((c) => c.accent)).toEqual([false, false, true, false, false, true, false, false, true]);
  });

  it('change rate exactly at a segment boundary', () => {
    const tl = new Timeline(seg({ ctx: 0, song: 0, rate: 1 }));
    tl.commit(seg({ ctx: 1.2, song: 1.2, rate: 0.5 }));
    const times = scheduleClicks(tl, 0, 4, 0.05).map((c) => +c.time.toFixed(9));
    expect(times).toEqual([0, 0.6, 1.2, 2.4, 3.6]);
  });
});

describe('guide notes', () => {
  const track = makeGuideTrack([
    { start_s: 1.0, end_s: 1.5, midi: 60 },
    { start_s: 2.0, end_s: 4.0, midi: 62 },
    { start_s: 4.5, end_s: 4.6, midi: 64 },
    { start_s: 5, end_s: 5, midi: 65 }, // zero length: dropped
  ]);

  it('drops invalid notes and sorts', () => {
    expect(track.notes.map((n) => n.midi)).toEqual([60, 62, 64]);
    expect(track.maxDur).toBeCloseTo(2, 12);
  });

  it('schedules notes starting in the window, mapped through the speed', () => {
    const tl = new Timeline(seg({ ctx: 0, song: 0, rate: 0.5 }));
    const p = tl.pieces(0, 10)[0];
    const ev = guideInPiece(p, 0, 3, track, false);
    expect(ev).toEqual([{ start: 2, end: 3, midi: 60, note: 0 }]);
  });

  it('re-triggers a note that is already sounding where coverage restarts', () => {
    const tl = new Timeline(seg({ ctx: 0, song: 0, rate: 1 }));
    const p = tl.pieces(0, 10)[0];
    expect(guideInPiece(p, 3, 3.5, track, false)).toEqual([]);
    expect(guideInPiece(p, 3, 3.5, track, true)).toEqual([{ start: 3, end: 4, midi: 62, note: 1 }]);
  });

  it('clips notes at a loop wrap and re-triggers them in the next pass', () => {
    const tl = new Timeline(seg({ ctx: 0, song: 1.8, rate: 1, loop: { start: 1.8, end: 3 } }));
    const [p0, p1] = tl.pieces(0, 2.4);
    const round = (ev: { start: number; end: number; midi: number; note: number }[]) =>
      ev.map((e) => ({ start: +e.start.toFixed(9), end: +e.end.toFixed(9), midi: e.midi, note: e.note }));
    expect(round(guideInPiece(p0, 0, 1.2, track, true))).toEqual([{ start: 0.2, end: 1.2, midi: 62, note: 1 }]);
    // Second pass: the note starting at 2.0 is heard again, 1.2 s later.
    expect(round(guideInPiece(p1, 1.2, 2.4, track, false))).toEqual([{ start: 1.4, end: 2.4, midi: 62, note: 1 }]);
  });
});

describe('count-in', () => {
  it('leads into the next beat, continuing the bar (start on beat 3 → "3 4 1 2")', () => {
    // 6.0 s is beat 10: the third beat of its bar.
    const plan = planCountIn({ now: 100, startPos: 6.0, speed: 1, bars: 1, beats, downbeats, clickLead: 0.08, minLead: 0.04 });
    expect(plan.beatsPerBar).toBe(4);
    expect(plan.clicks.map((c) => +(c.time - 100).toFixed(9))).toEqual([0.08, 0.68, 1.28, 1.88]);
    expect(plan.clicks.map((c) => c.accent)).toEqual([false, false, true, false]);
    expect(plan.songStart - 100).toBeCloseTo(2.48, 9);
  });

  it('stays phase-aligned when starting between beats', () => {
    const plan = planCountIn({ now: 0, startPos: 5.85, speed: 1, bars: 1, beats, downbeats, clickLead: 0.08, minLead: 0.04 });
    // The song reaches beat 6.0 0.15 s after it starts, exactly one beat after the last click.
    const last = plan.clicks[plan.clicks.length - 1].time;
    expect(plan.songStart + 0.15 - last).toBeCloseTo(BEAT, 9);
  });

  it('scales with the speed', () => {
    const plan = planCountIn({ now: 0, startPos: 2.4, speed: 0.5, bars: 2, beats, downbeats, clickLead: 0.1, minLead: 0.04 });
    expect(plan.clicks).toHaveLength(8);
    expect(plan.clicks[1].time - plan.clicks[0].time).toBeCloseTo(1.2, 9);
    expect(plan.clicks.filter((c) => c.accent)).toHaveLength(2);
  });

  it('respects the minimum lead (e.g. the time-stretch latency)', () => {
    const plan = planCountIn({ now: 0, startPos: 0, speed: 1.5, bars: 1, beats: [], downbeats: [], clickLead: 0.05, minLead: 3 });
    expect(plan.songStart).toBeGreaterThanOrEqual(3 - 1e-9);
  });

  it('defaults to 120 bpm in 4/4 without a beat grid, and starts right after the last click', () => {
    const plan = planCountIn({ now: 0, startPos: 0, speed: 1, bars: 1, beats: [], downbeats: [], clickLead: 0.1, minLead: 0.04 });
    expect(plan.clicks.map((c) => +c.time.toFixed(9))).toEqual([0.1, 0.6, 1.1, 1.6]);
    expect(plan.clicks.map((c) => c.accent)).toEqual([true, false, false, false]);
    expect(plan.songStart).toBeCloseTo(2.1, 9);
  });

  it('does not overlap a free intro: song starts one beat after the clicks', () => {
    // Beat grid starts at 5 s; playback starts at 0 (intro).
    const late = beats.map((b) => b + 5);
    const plan = planCountIn({ now: 0, startPos: 0, speed: 1, bars: 1, beats: late, downbeats: late.filter((_, i) => i % 4 === 0), clickLead: 0.1, minLead: 0.04 });
    expect(plan.songStart).toBeCloseTo(0.1 + 4 * BEAT, 9);
  });

  it('no bars, no clicks', () => {
    const plan = planCountIn({ now: 5, startPos: 0, speed: 1, bars: 0, beats, downbeats, clickLead: 0.1, minLead: 0.2 });
    expect(plan.clicks).toEqual([]);
    expect(plan.songStart).toBeCloseTo(5.2, 12);
  });
});

describe('localMeter', () => {
  it('reads 3/4 from the downbeats', () => {
    const b = Array.from({ length: 30 }, (_, i) => i * 0.5);
    const d = b.filter((_, i) => i % 3 === 0);
    expect(localMeter(b, d, 10)).toMatchObject({ beatLength: 0.5, beatsPerBar: 3, posInBar: 1 });
  });

  it('counts a pickup backwards from the first downbeat', () => {
    const b = [0, 0.5, 1, 1.5, 2, 2.5, 3];
    const d = [1, 3];
    expect(localMeter(b, d, 0).posInBar).toBe(2);
    expect(localMeter(b, d, 1).posInBar).toBe(3);
  });
});
