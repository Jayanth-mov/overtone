import { describe, expect, it } from 'vitest';
import {
  AudibleClock,
  MIN_LOOP_S,
  Timeline,
  activeLoop,
  pieceSongAt,
  segmentEndCtx,
  segmentPieces,
  songAtSegment,
  type ClockSegment,
} from './clock';

const seg = (p: Partial<ClockSegment>): ClockSegment => ({ ctx: 0, song: 0, rate: 1, loop: null, end: 100, ...p });

describe('songAtSegment', () => {
  it('holds still at rate 0', () => {
    const s = seg({ ctx: 2, song: 10, rate: 0 });
    expect(songAtSegment(s, 0)).toBe(10);
    expect(songAtSegment(s, 50)).toBe(10);
  });

  it('advances at the playback rate', () => {
    const s = seg({ ctx: 1, song: 5, rate: 0.75 });
    expect(songAtSegment(s, 1)).toBe(5);
    expect(songAtSegment(s, 3)).toBeCloseTo(6.5, 12);
    // Before its start a segment reports its start position.
    expect(songAtSegment(s, 0.5)).toBe(5);
  });

  it('clamps at the end of the song', () => {
    const s = seg({ ctx: 0, song: 98, rate: 1.5, end: 100 });
    expect(songAtSegment(s, 1)).toBeCloseTo(99.5, 12);
    expect(songAtSegment(s, 10)).toBe(100);
  });

  it('wraps inside a loop when it starts before the loop end', () => {
    const s = seg({ ctx: 0, song: 9, rate: 1, loop: { start: 10, end: 12 } });
    expect(songAtSegment(s, 0.5)).toBeCloseTo(9.5, 12);
    expect(songAtSegment(s, 2.9)).toBeCloseTo(11.9, 12);
    expect(songAtSegment(s, 3)).toBeCloseTo(10, 12); // exactly at the loop end: back to the start
    expect(songAtSegment(s, 3.5)).toBeCloseTo(10.5, 12);
    expect(songAtSegment(s, 3 + 2 * 7 + 0.25)).toBeCloseTo(10.25, 9);
  });

  it('wraps at the loop rate when stretched', () => {
    const s = seg({ ctx: 10, song: 10, rate: 1.25, loop: { start: 10, end: 11.5 } });
    // One pass of a 1.5 s loop takes 1.2 s at 1.25×.
    expect(songAtSegment(s, 10 + 1.2 + 0.4)).toBeCloseTo(10.5, 9);
  });

  it('ignores the loop when playback starts after the loop end', () => {
    const s = seg({ ctx: 0, song: 15, rate: 1, loop: { start: 10, end: 12 } });
    expect(activeLoop(s)).toBeNull();
    expect(songAtSegment(s, 5)).toBe(20);
  });

  it('ignores loops shorter than MIN_LOOP_S and while holding', () => {
    expect(activeLoop(seg({ loop: { start: 1, end: 1 + MIN_LOOP_S / 2 } }))).toBeNull();
    expect(activeLoop(seg({ rate: 0, loop: { start: 1, end: 3 } }))).toBeNull();
  });
});

describe('segmentEndCtx', () => {
  it('is when the song runs out, or never while looping or holding', () => {
    expect(segmentEndCtx(seg({ ctx: 2, song: 90, rate: 0.5, end: 100 }))).toBeCloseTo(22, 12);
    expect(segmentEndCtx(seg({ song: 5, loop: { start: 1, end: 6 } }))).toBe(Infinity);
    expect(segmentEndCtx(seg({ rate: 0 }))).toBe(Infinity);
  });
});

describe('segmentPieces', () => {
  it('returns one piece up to the song end without a loop', () => {
    const p = segmentPieces(seg({ ctx: 1, song: 90, rate: 2, end: 100 }), Infinity, 0, 1000);
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ ctx0: 1, ctx1: 6, song0: 90, song1: 100, endReason: 'end', fresh: true });
  });

  it('ends a piece at the next segment', () => {
    const p = segmentPieces(seg({ ctx: 0, song: 0, rate: 1 }), 4, 0, 10);
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ ctx1: 4, song1: 4, endReason: 'segment' });
  });

  it('splits at every loop wrap, with exact loop boundaries', () => {
    const s = seg({ ctx: 0, song: 9, rate: 1, loop: { start: 10, end: 12 } });
    const p = segmentPieces(s, Infinity, 0, 7.5);
    expect(p.map((x) => [x.ctx0, x.ctx1, x.song0, x.song1, x.endReason])).toEqual([
      [0, 3, 9, 12, 'wrap'],
      [3, 5, 10, 12, 'wrap'],
      [5, 7, 10, 12, 'wrap'],
      [7, 9, 10, 12, 'wrap'],
    ]);
  });

  it('only returns pieces that intersect the window', () => {
    const s = seg({ ctx: 0, song: 10, rate: 1, loop: { start: 10, end: 12 } });
    const p = segmentPieces(s, Infinity, 4.5, 5.5);
    expect(p.map((x) => x.ctx0)).toEqual([4]);
    expect(segmentPieces(s, Infinity, 6, 6)).toEqual([]);
    expect(segmentPieces(seg({ rate: 0 }), Infinity, 0, 10)).toEqual([]);
  });

  it('keeps piece songs exact for awkward rates (no drift across many wraps)', () => {
    const s = seg({ ctx: 0.123, song: 6, rate: 0.85, loop: { start: 6, end: 7.8 } });
    const p = segmentPieces(s, Infinity, 1000, 1001);
    for (const x of p) {
      expect(x.song0).toBe(6);
      expect(x.song1).toBe(7.8);
      expect(pieceSongAt(x, x.ctx0)).toBe(6);
    }
  });
});

describe('Timeline', () => {
  it('commits replace everything from the new segment on', () => {
    const tl = new Timeline(seg({ ctx: 0, rate: 0, song: 0 }));
    tl.commit(seg({ ctx: 1, song: 0, rate: 1 }));
    tl.commit(seg({ ctx: 5, song: 4, rate: 0.5 }));
    tl.commit(seg({ ctx: 3, song: 2, rate: 1.5 })); // supersedes the one at 5
    expect(tl.segments.map((s) => s.ctx)).toEqual([0, 1, 3]);
    expect(tl.songAt(4)).toBeCloseTo(3.5, 12);
  });

  it('keeps the position continuous across a speed change', () => {
    const tl = new Timeline(seg({ ctx: 0, song: 10, rate: 1 }));
    const t = 2.5;
    tl.commit(seg({ ctx: t, song: tl.songAt(t), rate: 0.75 }));
    expect(tl.songAt(t - 1e-9)).toBeCloseTo(12.5, 6);
    expect(tl.songAt(t)).toBeCloseTo(12.5, 12);
    expect(tl.songAt(t + 2)).toBeCloseTo(14, 12);
  });

  it('models a seek while playing: hold at the target until the new audio starts', () => {
    const tl = new Timeline(seg({ ctx: 0, song: 0, rate: 1 }));
    const audibleNow = 3;
    const startAt = 3.2;
    tl.commit(seg({ ctx: audibleNow, song: 20, rate: 0 }));
    tl.commit(seg({ ctx: startAt, song: 20, rate: 1 }));
    expect(tl.songAt(2.9)).toBeCloseTo(2.9, 12); // what was audible before the seek
    expect(tl.songAt(3)).toBe(20);
    expect(tl.songAt(3.1)).toBe(20);
    expect(tl.songAt(3.7)).toBeCloseTo(20.5, 12);
  });

  it('indexAt / at / prune', () => {
    const tl = new Timeline(seg({ ctx: 0, rate: 0 }));
    tl.commit(seg({ ctx: 1 }));
    tl.commit(seg({ ctx: 2 }));
    expect(tl.indexAt(-5)).toBe(0);
    expect(tl.indexAt(1)).toBe(1);
    expect(tl.indexAt(1.5)).toBe(1);
    expect(tl.indexAt(9)).toBe(2);
    tl.prune(1.5);
    expect(tl.segments.map((s) => s.ctx)).toEqual([1, 2]);
    tl.prune(0.5); // never drops the segment in effect
    expect(tl.segments).toHaveLength(2);
  });

  it('gives pieces across segments', () => {
    const tl = new Timeline(seg({ ctx: 0, song: 0, rate: 0 }));
    tl.commit(seg({ ctx: 1, song: 0, rate: 1 }));
    tl.commit(seg({ ctx: 3, song: 2, rate: 0.5 }));
    const p = tl.pieces(0, 5);
    expect(p.map((x) => [x.ctx0, x.ctx1, x.song0, x.rate])).toEqual([
      [1, 3, 0, 1],
      [3, 199, 2, 0.5],
    ]);
  });

  it('finds the end of the song across segments', () => {
    const tl = new Timeline(seg({ ctx: 0, song: 95, rate: 1, end: 100 }));
    expect(tl.endCtx(0)).toBe(5);
    tl.commit(seg({ ctx: 2, song: 97, rate: 0.5, end: 100 }));
    expect(tl.endCtx(0)).toBe(8);
    tl.commit(seg({ ctx: 4, song: 98, rate: 0, end: 100 }));
    expect(tl.endCtx(0)).toBe(Infinity);
  });
});

describe('AudibleClock', () => {
  type Stamp = { contextTime: number; performanceTime: number };
  type FakeCtx = { currentTime: number; state: string; baseLatency: number; outputLatency: number; ts?: Stamp; getOutputTimestamp(): Stamp };
  function fakeCtx(init: Partial<Omit<FakeCtx, 'getOutputTimestamp'>>): FakeCtx {
    const c: FakeCtx = {
      currentTime: 1,
      state: 'running',
      baseLatency: 0.005,
      outputLatency: 0.02,
      ...init,
      getOutputTimestamp: (): Stamp => c.ts ?? { contextTime: 0, performanceTime: 0 },
    };
    return c;
  }

  it('falls back to currentTime minus the output latency', () => {
    const ctx = fakeCtx({ currentTime: 2 });
    const clock = new AudibleClock(ctx, () => 0);
    expect(clock.latency()).toBeCloseTo(0.025, 12);
    expect(clock.now()).toBeCloseTo(1.975, 12);
  });

  it('interpolates from the last output timestamp', () => {
    const ctx = fakeCtx({ currentTime: 2.0, ts: { contextTime: 1.97, performanceTime: 1000 } });
    let perf = 1004;
    const clock = new AudibleClock(ctx, () => perf);
    expect(clock.now()).toBeCloseTo(1.974, 9);
    perf = 1010;
    expect(clock.now()).toBeCloseTo(1.98, 9);
  });

  it('never runs ahead of what has been rendered', () => {
    const ctx = fakeCtx({ currentTime: 2.0, ts: { contextTime: 1.99, performanceTime: 1000 } });
    const clock = new AudibleClock(ctx, () => 1090);
    expect(clock.now()).toBe(2.0);
  });

  it('is monotonic when timestamps jitter backwards', () => {
    const ctx = fakeCtx({ currentTime: 2.0, ts: { contextTime: 1.98, performanceTime: 1000 } });
    let perf = 1005;
    const clock = new AudibleClock(ctx, () => perf);
    const a = clock.now();
    // The next callback reports a slightly earlier position than we extrapolated.
    ctx.ts = { contextTime: 1.982, performanceTime: 1004 };
    perf = 1005.5;
    const b = clock.now();
    expect(b).toBeGreaterThanOrEqual(a);
  });

  it('does not extrapolate while the context is suspended', () => {
    const ctx = fakeCtx({ currentTime: 2.0, state: 'suspended', ts: { contextTime: 1.97, performanceTime: 1000 } });
    const clock = new AudibleClock(ctx, () => 5000);
    expect(clock.now()).toBeCloseTo(1.97, 12);
  });

  it('ignores implausible timestamps', () => {
    const ctx = fakeCtx({ currentTime: 5.0, ts: { contextTime: 0.5, performanceTime: 10 } });
    const clock = new AudibleClock(ctx, () => 11);
    expect(clock.now()).toBeCloseTo(4.975, 12);
  });
});
