import { describe, expect, it } from 'vitest';
import {
  centreOn,
  clampView,
  FollowTracker,
  followView,
  MIN_VIEW_SPAN,
  pageTo,
  pxPerSecond,
  scrollView,
  snapToNearest,
  timeToX,
  viewForRange,
  wheelDeltaPx,
  wheelZoomFactor,
  xToTime,
  zoomView,
} from './coords';

describe('time <-> x', () => {
  const view = { start: 10, end: 30 };
  it('maps the view edges to the canvas edges', () => {
    expect(timeToX(10, view, 1000)).toBe(0);
    expect(timeToX(30, view, 1000)).toBe(1000);
    expect(timeToX(20, view, 1000)).toBe(500);
    expect(pxPerSecond(view, 1000)).toBe(50);
  });

  it('round-trips', () => {
    for (const t of [10, 12.345, 19.9, 29.999, 5, 40]) {
      expect(xToTime(timeToX(t, view, 1234), view, 1234)).toBeCloseTo(t, 9);
    }
  });

  it('is safe with degenerate inputs', () => {
    expect(timeToX(5, { start: 3, end: 3 }, 100)).toBe(0);
    expect(timeToX(5, view, 0)).toBe(0);
    expect(xToTime(50, view, 0)).toBe(10);
  });
});

describe('clampView', () => {
  it('keeps a valid view unchanged', () => {
    expect(clampView(10, 20, 100)).toEqual({ start: 10, end: 20 });
  });

  it('shifts (does not shrink) a view that runs past either end', () => {
    expect(clampView(-5, 5, 100)).toEqual({ start: 0, end: 10 });
    expect(clampView(95, 105, 100)).toEqual({ start: 90, end: 100 });
  });

  it('caps the span at the song and widens tiny spans around their centre', () => {
    expect(clampView(-10, 500, 100)).toEqual({ start: 0, end: 100 });
    const v = clampView(50, 50.01, 100);
    expect(v.end - v.start).toBeCloseTo(MIN_VIEW_SPAN, 9);
    expect((v.start + v.end) / 2).toBeCloseTo(50.005, 9);
  });

  it('handles songs shorter than the minimum span and unknown durations', () => {
    expect(clampView(0, 0.01, 0.05)).toEqual({ start: 0, end: 0.05 });
    expect(clampView(-3, 7, 0)).toEqual({ start: 0, end: 10 });
    expect(clampView(Number.NaN, Number.NaN, 100)).toEqual({ start: 0, end: MIN_VIEW_SPAN });
  });
});

describe('zoomView', () => {
  it('keeps the anchor at the same screen position', () => {
    const view = { start: 20, end: 60 };
    const anchor = 30; // 25 % from the left
    const z = zoomView(view, 2, anchor, 200);
    expect(z.end - z.start).toBeCloseTo(20, 9);
    expect((anchor - z.start) / (z.end - z.start)).toBeCloseTo(0.25, 9);
    expect(timeToX(anchor, z, 800)).toBeCloseTo(timeToX(anchor, view, 800), 6);
  });

  it('zooming in then out by the same factor restores the view', () => {
    const view = { start: 33, end: 77 };
    const back = zoomView(zoomView(view, 1.5, 41, 200), 1 / 1.5, 41, 200);
    expect(back.start).toBeCloseTo(33, 9);
    expect(back.end).toBeCloseTo(77, 9);
  });

  it('zooms around the centre when the anchor is off screen', () => {
    const z = zoomView({ start: 0, end: 100 }, 4, 500, 1000);
    expect(z).toEqual({ start: 37.5, end: 62.5 });
  });

  it('stops at the minimum span and at the whole song, shifting at the edges', () => {
    const tiny = zoomView({ start: 10, end: 10.2 }, 100, 10.1, 100);
    expect(tiny.end - tiny.start).toBeCloseTo(MIN_VIEW_SPAN, 9);
    expect(zoomView({ start: 10, end: 20 }, 1 / 1000, 15, 100)).toEqual({ start: 0, end: 100 });
    // Zooming out near the end keeps the view inside the song.
    const edge = zoomView({ start: 90, end: 100 }, 0.5, 99, 100);
    expect(edge.end).toBe(100);
    expect(edge.end - edge.start).toBeCloseTo(20, 9);
  });

  it('ignores invalid factors', () => {
    const v = { start: 1, end: 2 };
    expect(zoomView(v, 0, 1.5, 10)).toBe(v);
    expect(zoomView(v, Number.POSITIVE_INFINITY, 1.5, 10)).toBe(v);
  });
});

describe('scrolling and paging', () => {
  it('scrolls without changing the span and stops at the ends', () => {
    expect(scrollView({ start: 10, end: 20 }, 5, 100)).toEqual({ start: 15, end: 25 });
    expect(scrollView({ start: 10, end: 20 }, -50, 100)).toEqual({ start: 0, end: 10 });
    expect(scrollView({ start: 80, end: 90 }, 50, 100)).toEqual({ start: 90, end: 100 });
  });

  it('pages so the playhead sits near the left edge', () => {
    const p = pageTo({ start: 0, end: 10 }, 10.5, 100);
    expect(p.start).toBeCloseTo(10.3, 9);
    expect(p.end - p.start).toBeCloseTo(10, 9);
    expect(centreOn({ start: 0, end: 10 }, 50, 100)).toEqual({ start: 45, end: 55 });
  });

  it('frames a selection with a margin', () => {
    const v = viewForRange({ start: 40, end: 50 }, 100);
    expect(v.start).toBeCloseTo(39.7, 9);
    expect(v.end).toBeCloseTo(50.3, 9);
  });
});

describe('followView (page-style follow)', () => {
  const view = { start: 10, end: 20 };
  const base = { view, duration: 100, playing: true, prevVisible: true };

  it('turns the page when the playhead runs off the right edge', () => {
    const next = followView({ ...base, prevT: 19.98, t: 20.01 });
    expect(next).not.toBeNull();
    expect(next!.start).toBeCloseTo(20.01 - 0.2, 6);
  });

  it('does nothing while the playhead is on screen', () => {
    expect(followView({ ...base, prevT: 15, t: 15.02 })).toBeNull();
    expect(followView({ ...base, prevT: 15, t: 15 })).toBeNull();
  });

  it('leaves a playhead the user scrolled away from alone, until it jumps', () => {
    expect(followView({ ...base, prevVisible: false, prevT: 50, t: 50.02 })).toBeNull();
    expect(followView({ ...base, prevVisible: false, prevT: 50, t: 80 })).not.toBeNull();
  });

  it('follows seeks while paused and loop wraps while playing', () => {
    expect(followView({ ...base, playing: false, prevVisible: true, prevT: 15, t: 70 })!.start).toBeCloseTo(69.8, 6);
    expect(followView({ ...base, prevT: 19.9, t: 4 })!.start).toBeCloseTo(3.8, 6);
  });

  it('does not move when paging would not change the view (end of song)', () => {
    expect(followView({ view: { start: 90, end: 100 }, duration: 100, playing: true, prevVisible: true, prevT: 99.99, t: 100 })).toBeNull();
  });

  it('shows the playhead when playback starts off screen', () => {
    expect(followView({ ...base, prevVisible: false, started: true, prevT: 50, t: 50 })!.start).toBeCloseTo(49.8, 6);
    expect(followView({ ...base, started: true, prevT: 15, t: 15 })).toBeNull(); // already visible
  });
});

describe('FollowTracker (frame by frame)', () => {
  const opts = { enabled: true, playing: true, duration: 100 };
  const FRAME = 1 / 60;

  /** Run frames from t0 for `seconds`, applying the views the tracker asks for. */
  function play(tr: FollowTracker, t0: number, seconds: number, view: { start: number; end: number }, o = opts) {
    let v = view;
    let t = t0;
    let pages = 0;
    for (let i = 0; i < Math.round(seconds / FRAME); i++) {
      t += FRAME;
      const next = tr.step(t, v, o);
      if (next) {
        v = next;
        pages++;
      }
    }
    return { view: v, t, pages };
  }

  it('turns pages while the playhead runs across them', () => {
    const tr = new FollowTracker(18, { start: 10, end: 20 }, true);
    const r = play(tr, 18, 15, { start: 10, end: 20 });
    expect(r.pages).toBe(2); // at 20 s and at ~29.8 s
    expect(r.t).toBeGreaterThanOrEqual(r.view.start);
    expect(r.t).toBeLessThanOrEqual(r.view.end);
    expect(r.view.end - r.view.start).toBeCloseTo(10, 9);
  });

  it('leaves the view alone after the user scrolls away during playback', () => {
    const tr = new FollowTracker(12, { start: 10, end: 20 }, true);
    let r = play(tr, 12, 0.5, { start: 10, end: 20 });
    expect(r.pages).toBe(0);
    // The user scrolls ahead to look at 60-70 s while it plays.
    r = play(tr, r.t, 2, { start: 60, end: 70 });
    expect(r.pages).toBe(0);
    expect(r.view).toEqual({ start: 60, end: 70 });
    // A zoom elsewhere is the same.
    r = play(tr, r.t, 1, { start: 61, end: 64 });
    expect(r.pages).toBe(0);
  });

  it('still follows seeks, loop wraps and a restart after the user scrolled away', () => {
    const tr = new FollowTracker(12, { start: 10, end: 20 }, true);
    expect(tr.step(12.02, { start: 60, end: 70 }, opts)).toBeNull(); // scrolled away
    // Seek (or loop wrap) to somewhere off screen: the page turns to it.
    expect(tr.step(40, { start: 60, end: 70 }, opts)!.start).toBeCloseTo(39.8, 6);
    // Paused, the user scrolls away again; starting playback brings the playhead back.
    const paused = { ...opts, playing: false };
    expect(tr.step(40, { start: 0, end: 10 }, paused)).toBeNull();
    expect(tr.step(40, { start: 0, end: 10 }, paused)).toBeNull();
    expect(tr.step(40, { start: 0, end: 10 }, opts)!.start).toBeCloseTo(39.8, 6);
  });

  it('keeps following through a zoom anchored at the playhead', () => {
    const tr = new FollowTracker(15, { start: 10, end: 20 }, true);
    expect(tr.step(15.02, { start: 12.5, end: 17.5 }, opts)).toBeNull(); // zoomed in around 15 s
    const r = play(tr, 15.02, 3, { start: 12.5, end: 17.5 });
    expect(r.pages).toBe(1);
  });

  it('does nothing while disabled (follow off, or a drag in progress)', () => {
    const tr = new FollowTracker(19.9, { start: 10, end: 20 }, true);
    const r = play(tr, 19.9, 2, { start: 10, end: 20 }, { ...opts, enabled: false });
    expect(r.pages).toBe(0);
  });
});

describe('snapToNearest', () => {
  const beats = [0.5, 1, 1.5, 2, 2.5];
  it('snaps within the threshold only', () => {
    expect(snapToNearest(1.04, beats, 0.05)).toBe(1);
    expect(snapToNearest(1.2, beats, 0.05)).toBe(1.2);
    expect(snapToNearest(1.26, beats, 0.3)).toBe(1.5);
    expect(snapToNearest(-1, beats, 2)).toBe(0.5);
    expect(snapToNearest(9, beats, 10)).toBe(2.5);
    expect(snapToNearest(1, [], 1)).toBe(1);
  });
});

describe('wheel helpers', () => {
  it('normalises delta modes', () => {
    expect(wheelDeltaPx(3, 0, 500)).toBe(3);
    expect(wheelDeltaPx(3, 1, 500)).toBe(48);
    expect(wheelDeltaPx(1, 2, 500)).toBe(500);
  });

  it('zooms in for negative deltas, out for positive, clamped per event', () => {
    expect(wheelZoomFactor(-100)).toBeGreaterThan(1);
    expect(wheelZoomFactor(100)).toBeLessThan(1);
    expect(wheelZoomFactor(-100) * wheelZoomFactor(100)).toBeCloseTo(1, 9);
    expect(wheelZoomFactor(-10_000)).toBe(2);
    expect(wheelZoomFactor(10_000)).toBe(0.5);
  });
});
