import * as alphaTab from '@coderline/alphatab';
import { describe, expect, it, vi } from 'vitest';
import { buildTimeMap } from '../../score/timemap';
import { makeScore } from '../../score/interpret/fixtures';
import { cursorAt, followScroll, mergeBeats, tickForBeat, type SheetGeometry } from './cursor';
import { applyTheme, parseCssColor, texKey, tokenColor } from './sheetView';

// 2 bars of 4/4 at 120 BPM starting at 0.5 s: one beat = 0.5 s = 480 ticks.
const score = makeScore({ bars: 2, bpm: 120, noMelody: true });
const tm = buildTimeMap(score);
const geometry: SheetGeometry = {
  width: 400,
  height: 200,
  bars: [
    { index: 0, x: 0, y: 10, w: 100, h: 80, system: 0, beats: mergeBeats([0, 480, 960, 1440].map((o, i) => ({ offset: o, x: 10 + i * 20 }))) },
    { index: 1, x: 100, y: 10, w: 100, h: 80, system: 0, beats: [{ offset: 0, x: 110 }] },
  ],
};

describe('sheet cursor', () => {
  it('merges beats of all staves into one x per offset', () => {
    const merged = mergeBeats([
      { offset: 480, x: 31 },
      { offset: 0, x: 12 },
      { offset: 480, x: 30 },
      { offset: 960, x: 29 }, // a staff disagreeing by a pixel must not move the cursor backwards
    ]);
    expect(merged).toEqual([
      { offset: 0, x: 12 },
      { offset: 480, x: 30 },
      { offset: 960, x: 30 },
    ]);
  });

  it('interpolates between beats', () => {
    const t = tm.tickToSeconds(720); // halfway between beat 2 and beat 3 of bar 0
    const pos = cursorAt(geometry, score.bars, tm, t)!;
    expect(pos.bar).toBe(0);
    expect(pos.x).toBeCloseTo(40, 5);
    expect(pos.box).toEqual({ x: 0, y: 10, w: 100, h: 80 });
  });

  it('runs to the end of the bar after the last beat', () => {
    const pos = cursorAt(geometry, score.bars, tm, tm.tickToSeconds(1920 + 960))!;
    expect(pos.bar).toBe(1);
    expect(pos.x).toBeGreaterThan(110);
    expect(pos.x).toBeLessThan(200);
  });

  it('sits on the first beat before the song starts', () => {
    const pos = cursorAt(geometry, score.bars, tm, 0)!;
    expect(pos.bar).toBe(0);
    expect(pos.x).toBe(10);
  });

  it('shows nothing without geometry', () => {
    expect(cursorAt({ bars: [], width: 0, height: 0 }, score.bars, tm, 1)).toBeNull();
  });

  it('converts alphaTab beat starts to score ticks', () => {
    expect(tickForBeat(score.bars, 1, 960)).toBe(1920 + 480);
    expect(tickForBeat(score.bars, 9, 0)).toBeNull();
  });

  it('scrolls only when the cursor leaves the comfortable area', () => {
    const pos = { bar: 0, x: 50, box: { x: 0, y: 900, w: 100, h: 120 }, system: 4 };
    expect(followScroll(pos, { scrollTop: 0, scrollLeft: 0, height: 600, width: 800 }, 'page')).toEqual({ top: 820 });
    expect(followScroll(pos, { scrollTop: 850, scrollLeft: 0, height: 600, width: 800 }, 'page')).toBeNull();
    const far = { ...pos, x: 2000 };
    expect(followScroll(far, { scrollTop: 0, scrollLeft: 0, height: 600, width: 800 }, 'horizontal')!.left).toBeCloseTo(2000 - 264, 5);
  });

  it('after a seek, scrolls only when the cursor is out of sight', () => {
    const view = { scrollTop: 0, scrollLeft: 0, height: 600, width: 800 };
    // A system half off the bottom: playback scrolls ahead, a seek (e.g. a click on it) does not.
    const low = { bar: 3, x: 50, box: { x: 0, y: 420, w: 100, h: 300 }, system: 2 };
    expect(followScroll(low, view, 'page', 'play')).not.toBeNull();
    expect(followScroll(low, view, 'page', 'seek')).toBeNull();
    // Out of sight: both scroll to it.
    const away = { ...low, box: { ...low.box, y: 3000 } };
    expect(followScroll(away, view, 'page', 'seek')).toEqual({ top: 2920 });
    // Horizontal: a cursor near the right edge stays put after a seek but is followed during playback.
    const edge = { ...low, x: 760 };
    expect(followScroll(edge, view, 'horizontal', 'play')).not.toBeNull();
    expect(followScroll(edge, view, 'horizontal', 'seek')).toBeNull();
    expect(followScroll({ ...low, x: 1700 }, view, 'horizontal', 'seek')!.left).toBeCloseTo(1700 - 264, 5);
  });
});

describe('sheet theme helpers', () => {
  it('parses CSS colours from the tokens', () => {
    expect(parseCssColor('#2d8ceb')).toEqual({ r: 45, g: 140, b: 235, a: 255 });
    expect(parseCssColor(' #fff ')).toEqual({ r: 255, g: 255, b: 255, a: 255 });
    expect(parseCssColor('rgba(45, 140, 235, 0.16)')).toEqual({ r: 45, g: 140, b: 235, a: 41 });
    expect(parseCssColor('rgb(1 2 3)')).toEqual({ r: 1, g: 2, b: 3, a: 255 });
    expect(parseCssColor('tomato')).toBeNull();
  });

  it('tags renders with a stable key', () => {
    expect(texKey('abc')).toBe(texKey('abc'));
    expect(texKey('abc')).not.toBe(texKey('abd'));
  });

  it('takes alphaTab colours from the design tokens only', () => {
    const root = document.documentElement;
    const settings = new alphaTab.Settings();
    const defaultStaffLine = settings.display.resources.staffLineColor.rgba;
    // Without tokens alphaTab keeps its own defaults (no hard-coded fallbacks).
    expect(tokenColor('--ot-text-faint')).toBeNull();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    applyTheme(settings);
    expect(settings.display.resources.staffLineColor.rgba).toBe(defaultStaffLine);
    expect(warn).toHaveBeenCalled();
    root.style.setProperty('--ot-text-strong', '#ececec');
    root.style.setProperty('--ot-text-faint', 'rgb(94, 94, 94)');
    try {
      const themed = new alphaTab.Settings();
      applyTheme(themed);
      expect(themed.display.resources.mainGlyphColor.rgba).toBe(new alphaTab.model.Color(236, 236, 236, 255).rgba);
      expect(themed.display.resources.staffLineColor.rgba).toBe(new alphaTab.model.Color(94, 94, 94, 255).rgba);
    } finally {
      root.style.removeProperty('--ot-text-strong');
      root.style.removeProperty('--ot-text-faint');
      warn.mockRestore();
    }
  });
});
